"""
Bulk ingestion pipeline: chunks and embeds ALL AdaptLearn data into PostgreSQL
pgvector (Document + DocumentChunk, 384-dim BAAI/bge-small-en-v1.5).

Sources ingested (idempotent — skips already indexed docs unless --force):
  1. All database Notes PDFs (linked via Document.noteId -> Notes.id)
  2. All knowledge/<subject>/*.md files (module notes, textbooks, Q-bank solutions)
  3. All DATA/question_papers/**/*.md files (PYQs, model papers, important questions)
  4. All database Topic/SubTopic syllabus rows, Assignments, and Test Questions

Usage:
  python backend/scripts/ingest_all_to_pgvector.py
  python backend/scripts/ingest_all_to_pgvector.py --force
  python backend/scripts/ingest_all_to_pgvector.py --subject BCS302
"""

import argparse
import hashlib
import os
import re
import sys
import time
import uuid
import warnings
from collections import defaultdict
from pathlib import Path

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
warnings.filterwarnings("ignore")

# Stub mismatched torchvision before importing transformers
sys.modules["torchvision"] = None

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

import numpy as np
import psycopg2
from psycopg2.extras import execute_values
import pymupdf
import torch
from transformers import AutoModel, AutoTokenizer

pymupdf.TOOLS.mupdf_display_errors(False)

REPO_ROOT = Path(__file__).resolve().parents[2]
KNOWLEDGE_ROOT = REPO_ROOT / "knowledge"
QP_ROOT = REPO_ROOT / "DATA" / "question_papers"
ENV_PATH = REPO_ROOT / "backend" / ".env"

MODEL_ID = os.environ.get("RAG_EMBED_MODEL", "BAAI/bge-small-en-v1.5")
CHUNK_TARGET = 1050
CHUNK_OVERLAP = 150
CHUNK_MIN = 80
MAX_TOKENS = 384
BATCH_SIZE = 64
MAX_CHUNKS_PER_DOC = 1200


def load_database_url() -> str:
    if os.environ.get("DATABASE_URL"):
        url = os.environ["DATABASE_URL"]
    else:
        url = ""
        if ENV_PATH.exists():
            for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
                m = re.match(r'^DATABASE_URL\s*=\s*"?([^"]+)"?', line.strip())
                if m:
                    url = m.group(1)
                    break
    if not url:
        raise RuntimeError("DATABASE_URL not found in environment or backend/.env")
    # Strip Prisma-specific query params if present
    return url.split("?")[0]


def clean_text(raw: str) -> str:
    text = raw.replace("\xa0", " ").replace("\x0c", "\n").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[\x00-\x08\x0b\x0e-\x1f\x7f]", "", text)
    out = []
    for line in text.split("\n"):
        s = line.strip()
        if re.match(r"^\d{1,4}$", s):
            continue
        if re.match(r"^(vtucode\.in|vtupulse\.com|azdocuments\.in|downloaded from|www\.vtu)", s, re.I):
            continue
        out.append(line.rstrip())
    text = "\n".join(out)
    text = re.sub(r"[ \t]{3,}", "  ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def split_chunks(text: str, is_qbank: bool = False) -> list[str]:
    text = text.strip()
    if len(text) < CHUNK_MIN:
        return []
    if len(text) <= CHUNK_TARGET + 150:
        return [text]

    if is_qbank:
        blocks = [b.strip() for b in re.split(r"\n(?=###?\s+)|(?:\n---+\n)", text) if b.strip()]
    else:
        blocks = [p.strip() for p in re.split(r"\n\s*\n+", text) if p.strip()]
    if len(blocks) <= 1:
        blocks = [p.strip() for p in text.split("\n") if p.strip()]

    chunks: list[str] = []
    curr = ""
    for block in blocks:
        if len(block) > CHUNK_TARGET + 250:
            if len(curr) >= CHUNK_MIN:
                chunks.append(curr.strip())
                curr = ""
            sentences = re.split(r"(?<=[.!?])\s+", block)
            for sent in sentences:
                sent = sent.strip()
                if not sent:
                    continue
                if len(sent) > CHUNK_TARGET + 250:
                    step = max(250, CHUNK_TARGET - CHUNK_OVERLAP)
                    for i in range(0, len(sent), step):
                        piece = sent[i : i + CHUNK_TARGET].strip()
                        if len(piece) >= CHUNK_MIN:
                            chunks.append(piece)
                    curr = ""
                elif len(curr) + len(sent) + 1 <= CHUNK_TARGET:
                    curr = f"{curr} {sent}".strip() if curr else sent
                else:
                    if len(curr) >= CHUNK_MIN:
                        chunks.append(curr.strip())
                    tail = curr[-CHUNK_OVERLAP:].strip() if len(curr) > CHUNK_OVERLAP else ""
                    curr = f"{tail} {sent}".strip() if tail else sent
            continue

        if len(curr) + len(block) + 2 <= CHUNK_TARGET:
            curr = f"{curr}\n\n{block}" if curr else block
        else:
            if len(curr) >= CHUNK_MIN:
                chunks.append(curr.strip())
            tail = curr[-CHUNK_OVERLAP:].strip() if len(curr) > CHUNK_OVERLAP else ""
            curr = f"{tail}\n\n{block}" if tail else block

    if len(curr) >= CHUNK_MIN:
        chunks.append(curr.strip())
    return chunks


def normalize_sig(text: str) -> str:
    return re.sub(r"[^a-z0-9]", "", text.lower())[:160]


class Embedder:
    def __init__(self):
        t0 = time.time()
        self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self.tokenizer = AutoTokenizer.from_pretrained(MODEL_ID, local_files_only=True)
        self.model = AutoModel.from_pretrained(MODEL_ID, local_files_only=True)
        self.model.eval().to(self.device)
        print(f"Loaded {MODEL_ID} on {self.device} in {time.time() - t0:.2f}s", flush=True)

    def encode(self, texts: list[str]) -> list[str]:
        if not texts:
            return []
        # Sort by length for minimal padding overhead -> ~2x faster on CPU
        order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
        results: list[str] = [""] * len(texts)
        with torch.no_grad():
            for start in range(0, len(order), BATCH_SIZE):
                idxs = order[start : start + BATCH_SIZE]
                batch = [texts[i] for i in idxs]
                enc = self.tokenizer(
                    batch,
                    padding=True,
                    truncation=True,
                    max_length=MAX_TOKENS,
                    return_tensors="pt",
                ).to(self.device)
                out = self.model(**enc)
                cls_emb = out.last_hidden_state[:, 0]
                normed = torch.nn.functional.normalize(cls_emb, p=2, dim=1)
                arr = normed.cpu().numpy().astype(np.float32)
                for idx, row in zip(idxs, arr):
                    results[idx] = "[" + ",".join(f"{x:.5f}" for x in row) + "]"
        return results


def upsert_document(cur, doc_id: str | None, *, title: str, subject_code: str, module_number, file_url: str, doc_type: str, uploaded_by=None, note_id=None, content_hash=None, index_status: str = "indexed", page_count: int = 0) -> str:
    if doc_id:
        cur.execute(
            '''UPDATE "Document"
               SET title=%s, "subjectCode"=%s, "moduleNumber"=%s, "fileUrl"=%s,
                   "docType"=%s, "uploadedByTeacherId"=%s, "contentHash"=%s,
                   "indexStatus"=%s, "pageCount"=%s
               WHERE id=%s''',
            (title, subject_code, module_number, file_url, doc_type, uploaded_by, content_hash, index_status, page_count, doc_id),
        )
        return doc_id
    new_id = str(uuid.uuid4())
    cur.execute(
        '''INSERT INTO "Document"
           (id, title, "subjectCode", "moduleNumber", "fileUrl", "docType",
            "uploadedByTeacherId", "noteId", "contentHash", "indexStatus", "pageCount", "createdAt")
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW())''',
        (new_id, title, subject_code, module_number, file_url, doc_type, uploaded_by, note_id, content_hash, index_status, page_count),
    )
    return new_id


def replace_chunks(cur, doc_id: str, subject_code: str, module_number, chunks: list[tuple[int | None, str]], vectors: list[str]):
    cur.execute('DELETE FROM "DocumentChunk" WHERE "sourceDocumentId" = %s', (doc_id,))
    if not chunks:
        return
    rows = [
        (str(uuid.uuid4()), doc_id, subject_code, module_number, page_num, content, vec)
        for (page_num, content), vec in zip(chunks, vectors)
    ]
    execute_values(
        cur,
        '''INSERT INTO "DocumentChunk"
           (id, "sourceDocumentId", "subjectCode", "moduleNumber", "pageNumber", content, embedding, "createdAt")
           VALUES %s''',
        rows,
        template="(%s, %s, %s, %s, %s, %s, %s::vector, NOW())",
        page_size=200,
    )


def ingest_notes_pdfs(conn, embedder: Embedder, force: bool, subject_filter: str | None):
    cur = conn.cursor()
    if subject_filter:
        cur.execute(
            '''SELECT id, "subjectCode", "moduleNumber", title, "filePath", "fileUrl", "uploadedByTeacherId"
               FROM "Notes" WHERE "subjectCode"=%s ORDER BY "subjectCode", "moduleNumber", title''',
            (subject_filter,),
        )
    else:
        cur.execute(
            '''SELECT id, "subjectCode", "moduleNumber", title, "filePath", "fileUrl", "uploadedByTeacherId"
               FROM "Notes" ORDER BY "subjectCode", "moduleNumber", title'''
        )
    notes = cur.fetchall()
    print(f"\n[1/4] Notes PDFs to check: {len(notes)}", flush=True)

    indexed = 0
    skipped = 0
    no_text = 0
    errors = 0
    total_chunks = 0
    t_start = time.time()

    for idx, (note_id, subj, mod, title, fpath, furl, teacher_id) in enumerate(notes, 1):
        cur.execute('SELECT id, "indexStatus" FROM "Document" WHERE "noteId" = %s', (note_id,))
        existing = cur.fetchone()
        if existing and not force and existing[1] in ("indexed", "no_text"):
            skipped += 1
            continue

        existing_id = existing[0] if existing else None
        if not fpath or not os.path.exists(fpath):
            upsert_document(cur, existing_id, title=title, subject_code=subj, module_number=mod, file_url=furl, doc_type="notes", uploaded_by=teacher_id, note_id=note_id, index_status="error", page_count=0)
            conn.commit()
            errors += 1
            continue

        try:
            content_hash = hashlib.sha256(Path(fpath).read_bytes()).hexdigest()
            doc = pymupdf.open(fpath)
            page_count = len(doc)
            chunks: list[tuple[int | None, str]] = []
            seen_local = set()
            for p_idx in range(page_count):
                text = clean_text(doc[p_idx].get_text("text"))
                if len(text) < CHUNK_MIN:
                    continue
                for piece in split_chunks(text, is_qbank=False):
                    sig = normalize_sig(piece)
                    if sig in seen_local:
                        continue
                    seen_local.add(sig)
                    chunks.append((p_idx + 1, piece))
                    if len(chunks) >= MAX_CHUNKS_PER_DOC:
                        break
                if len(chunks) >= MAX_CHUNKS_PER_DOC:
                    break
            doc.close()

            if not chunks:
                upsert_document(cur, existing_id, title=title, subject_code=subj, module_number=mod, file_url=furl, doc_type="notes", uploaded_by=teacher_id, note_id=note_id, content_hash=content_hash, index_status="no_text", page_count=page_count)
                conn.commit()
                no_text += 1
                continue

            prefix = f"{title} | {subj}" + (f" Module {mod}" if mod else "")
            vecs = embedder.encode([f"{prefix}\n{c}" for _, c in chunks])
            doc_id = upsert_document(cur, existing_id, title=title, subject_code=subj, module_number=mod, file_url=furl, doc_type="notes", uploaded_by=teacher_id, note_id=note_id, content_hash=content_hash, index_status="indexed", page_count=page_count)
            replace_chunks(cur, doc_id, subj, mod, chunks, vecs)
            conn.commit()

            indexed += 1
            total_chunks += len(chunks)
            if idx % 20 == 0 or idx == len(notes):
                elapsed = time.time() - t_start
                print(f"  [{idx}/{len(notes)}] indexed={indexed} no_text={no_text} skipped={skipped} err={errors} chunks={total_chunks} ({elapsed:.1f}s)", flush=True)
        except Exception as exc:
            conn.rollback()
            upsert_document(cur, existing_id, title=title, subject_code=subj, module_number=mod, file_url=furl, doc_type="notes", uploaded_by=teacher_id, note_id=note_id, index_status="error", page_count=0)
            conn.commit()
            errors += 1
            print(f"  [ERR] {subj} {title}: {exc}", flush=True)

    print(f"  DONE Notes PDFs: indexed={indexed}, no_text={no_text}, skipped={skipped}, errors={errors}, chunks={total_chunks}", flush=True)
    return total_chunks


def detect_module_num(filename: str) -> int | None:
    m = re.search(r"module\s*[_-]?\s*(\d+)", filename, re.I)
    if m:
        val = int(m.group(1))
        if 1 <= val <= 5:
            return val
    return None


def ingest_markdown_sources(conn, embedder: Embedder, force: bool, subject_filter: str | None):
    cur = conn.cursor()
    sources: list[tuple[str, str, int | None, str, str, Path]] = []

    # 2. knowledge/<subject>/*.md
    if KNOWLEDGE_ROOT.exists():
        for subj_dir in sorted(KNOWLEDGE_ROOT.iterdir()):
            if not subj_dir.is_dir():
                continue
            subj = subj_dir.name
            if subject_filter and subj != subject_filter:
                continue
            for md_file in sorted(subj_dir.glob("*.md")):
                fname = md_file.name.lower()
                doc_type = "qbank" if "question_bank" in fname or "important_questions" in fname else (
                    "textbook" if "textbook" in fname else "knowledge"
                )
                mod = detect_module_num(md_file.name)
                title = f"{subj} — {md_file.stem.replace('_', ' ').title()}"
                file_url = f"knowledge://{subj}/{md_file.name}"
                sources.append((subj, title, mod, file_url, doc_type, md_file))

    # 3. DATA/question_papers/<sem>/<subject>/*.md
    if QP_ROOT.exists():
        for sem_dir in sorted(QP_ROOT.iterdir()):
            if not sem_dir.is_dir():
                continue
            for subj_dir in sorted(sem_dir.iterdir()):
                if not subj_dir.is_dir():
                    continue
                subj = subj_dir.name
                if subject_filter and subj != subject_filter:
                    continue
                for md_file in sorted(subj_dir.glob("*.md")):
                    if md_file.name.lower() == "textbook_notes.md":
                        continue
                    title = f"{subj} — {md_file.stem.replace('_', ' ').title()}"
                    file_url = f"qpaper://{subj}/{md_file.name}"
                    sources.append((subj, title, None, file_url, "pyq", md_file))

    print(f"\n[2-3/4] Markdown knowledge & PYQ files to check: {len(sources)}", flush=True)
    indexed = 0
    skipped = 0
    total_chunks = 0
    t_start = time.time()

    for idx, (subj, title, mod, file_url, doc_type, md_path) in enumerate(sources, 1):
        cur.execute('SELECT id, "indexStatus" FROM "Document" WHERE "fileUrl" = %s', (file_url,))
        existing = cur.fetchone()
        if existing and not force and existing[1] == "indexed":
            skipped += 1
            continue
        existing_id = existing[0] if existing else None

        raw = md_path.read_text(encoding="utf-8", errors="replace")
        text = clean_text(raw)
        is_qbank = doc_type in ("qbank", "pyq")
        pieces = split_chunks(text, is_qbank=is_qbank)

        seen_local = set()
        chunks: list[tuple[int | None, str]] = []
        for piece in pieces:
            sig = normalize_sig(piece)
            if sig in seen_local:
                continue
            seen_local.add(sig)
            chunks.append((None, piece))
            if len(chunks) >= MAX_CHUNKS_PER_DOC:
                break

        if not chunks:
            continue

        content_hash = hashlib.sha256(raw.encode("utf-8", errors="ignore")).hexdigest()
        prefix = f"{title}" + (f" Module {mod}" if mod else "")
        vecs = embedder.encode([f"{prefix}\n{c}" for _, c in chunks])
        doc_id = upsert_document(cur, existing_id, title=title, subject_code=subj, module_number=mod, file_url=file_url, doc_type=doc_type, content_hash=content_hash, index_status="indexed", page_count=1)
        replace_chunks(cur, doc_id, subj, mod, chunks, vecs)
        conn.commit()

        indexed += 1
        total_chunks += len(chunks)
        if idx % 20 == 0 or idx == len(sources):
            print(f"  [{idx}/{len(sources)}] indexed={indexed} skipped={skipped} chunks={total_chunks} ({time.time() - t_start:.1f}s)", flush=True)

    print(f"  DONE Markdown: indexed={indexed}, skipped={skipped}, chunks={total_chunks}", flush=True)
    return total_chunks


def ingest_structured_db_entities(conn, embedder: Embedder, force: bool, subject_filter: str | None):
    cur = conn.cursor()
    print("\n[4/4] Structured DB entities (Topics, SubTopics, CourseOutcomes, Assignments, Test Questions)", flush=True)
    docs_to_build: list[tuple[str, str, int | None, str, str, list[tuple[int | None, str]]]] = []

    # Group Topics + SubTopics by subject + module
    cur.execute(
        '''SELECT t."subjectCode", t."moduleNumber", t.name, t.description,
                  COALESCE(string_agg(st.title, '; ' ORDER BY st."orderIndex"), '') AS subtopics
           FROM "Topic" t
           LEFT JOIN "SubTopic" st ON st."topicId" = t.id
           GROUP BY t.id, t."subjectCode", t."moduleNumber", t.name, t.description
           ORDER BY t."subjectCode", t."moduleNumber", t."order"'''
    )
    topics_by_subj: dict[tuple[str, int], list[str]] = defaultdict(list)
    for subj, mod, name, desc, subtopics in cur.fetchall():
        if subject_filter and subj != subject_filter:
            continue
        line = f"Topic: {name}"
        if desc:
            line += f"\nDescription: {desc}"
        if subtopics:
            line += f"\nSubtopics: {subtopics}"
        topics_by_subj[(subj, mod)].append(line)

    for (subj, mod), lines in sorted(topics_by_subj.items()):
        body = f"{subj} Module {mod} Syllabus Topics\n\n" + "\n\n".join(lines)
        chunks = [(None, p) for p in split_chunks(body)]
        docs_to_build.append((subj, f"{subj} Module {mod} — Syllabus Topics", mod, f"db://syllabus/{subj}/module{mod}", "syllabus", chunks))

    # Assignments grouped by subject
    cur.execute('SELECT "subjectCode", title, description FROM "Assignment" ORDER BY "subjectCode", title')
    assign_by_subj: dict[str, list[str]] = defaultdict(list)
    for subj, title, desc in cur.fetchall():
        if subject_filter and subj != subject_filter:
            continue
        assign_by_subj[subj].append(f"Assignment: {title}\n{desc or ''}".strip())

    for subj, lines in sorted(assign_by_subj.items()):
        body = f"{subj} Assignments\n\n" + "\n\n".join(lines)
        chunks = [(None, p) for p in split_chunks(body)]
        docs_to_build.append((subj, f"{subj} — Assignments", None, f"db://assignments/{subj}", "assignment", chunks))

    # Test Questions grouped by subject
    cur.execute(
        '''SELECT t."subjectCode", t.title, q.text, q."modelAnswer"
           FROM "Question" q
           JOIN "Test" t ON t.id = q."testId"
           ORDER BY t."subjectCode", t.title'''
    )
    q_by_subj: dict[str, list[str]] = defaultdict(list)
    for subj, test_title, qtext, model_ans in cur.fetchall():
        if subject_filter and subj != subject_filter:
            continue
        entry = f"Test: {test_title}\nQuestion: {qtext}"
        if model_ans:
            entry += f"\nModel Answer: {model_ans}"
        q_by_subj[subj].append(entry)

    for subj, lines in sorted(q_by_subj.items()):
        body = f"{subj} Assessment Questions\n\n" + "\n\n".join(lines)
        chunks = [(None, p) for p in split_chunks(body)]
        docs_to_build.append((subj, f"{subj} — Assessment Questions", None, f"db://questions/{subj}", "assessment", chunks))

    indexed = 0
    total_chunks = 0
    for subj, title, mod, file_url, doc_type, chunks in docs_to_build:
        if not chunks:
            continue
        cur.execute('SELECT id, "indexStatus" FROM "Document" WHERE "fileUrl" = %s', (file_url,))
        existing = cur.fetchone()
        if existing and not force and existing[1] == "indexed":
            continue
        existing_id = existing[0] if existing else None
        vecs = embedder.encode([f"{title}\n{c}" for _, c in chunks])
        doc_id = upsert_document(cur, existing_id, title=title, subject_code=subj, module_number=mod, file_url=file_url, doc_type=doc_type, index_status="indexed", page_count=1)
        replace_chunks(cur, doc_id, subj, mod, chunks, vecs)
        conn.commit()
        indexed += 1
        total_chunks += len(chunks)

    print(f"  DONE Structured DB: indexed={indexed} docs, chunks={total_chunks}", flush=True)
    return total_chunks


def ensure_indexes(conn):
    cur = conn.cursor()
    print("\nCreating pgvector HNSW and full-text GIN indexes...", flush=True)
    cur.execute(
        '''CREATE INDEX IF NOT EXISTS "DocumentChunk_embedding_hnsw_idx"
           ON "DocumentChunk" USING hnsw (embedding vector_cosine_ops)
           WITH (m = 16, ef_construction = 64)'''
    )
    cur.execute(
        '''CREATE INDEX IF NOT EXISTS "DocumentChunk_content_fts_idx"
           ON "DocumentChunk" USING gin (to_tsvector('english', content))'''
    )
    cur.execute(
        '''CREATE INDEX IF NOT EXISTS "DocumentChunk_doc_idx"
           ON "DocumentChunk" ("sourceDocumentId")'''
    )
    conn.commit()
    print("Indexes ready!", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--force", action="store_true", help="Re-index already indexed documents")
    parser.add_argument("--subject", type=str, help="Only ingest one subject code (e.g. BCS302)")
    args = parser.parse_args()

    t0 = time.time()
    db_url = load_database_url()
    conn = psycopg2.connect(db_url)
    embedder = Embedder()

    c_notes = ingest_notes_pdfs(conn, embedder, args.force, args.subject)
    c_md = ingest_markdown_sources(conn, embedder, args.force, args.subject)
    c_db = ingest_structured_db_entities(conn, embedder, args.force, args.subject)
    ensure_indexes(conn)

    cur = conn.cursor()
    cur.execute('SELECT COUNT(*) FROM "Document"')
    doc_total = cur.fetchone()[0]
    cur.execute('SELECT COUNT(*) FROM "DocumentChunk"')
    chunk_total = cur.fetchone()[0]
    cur.execute('SELECT "indexStatus", COUNT(*) FROM "Document" GROUP BY "indexStatus" ORDER BY "indexStatus"')
    status_counts = cur.fetchall()
    cur.execute('SELECT "docType", COUNT(*) FROM "Document" GROUP BY "docType" ORDER BY "docType"')
    type_counts = cur.fetchall()
    conn.close()

    print("\n" + "=" * 60)
    print(f"INGEST COMPLETE in {time.time() - t0:.1f}s")
    print(f"New chunks added: notes={c_notes}, markdown={c_md}, structured_db={c_db}")
    print(f"Total Documents in DB: {doc_total}")
    print(f"Total DocumentChunks (pgvector 384-dim) in DB: {chunk_total}")
    print(f"By status: {status_counts}")
    print(f"By docType: {type_counts}")
    print("=" * 60, flush=True)


if __name__ == "__main__":
    main()
