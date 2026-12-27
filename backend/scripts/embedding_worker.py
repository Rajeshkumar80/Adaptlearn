"""
Persistent JSON-lines embedding & PDF-extraction worker for AdaptLearn RAG.

Uses the locally cached BAAI/bge-small-en-v1.5 (384-dim) model so vectors from
bulk ingestion, teacher PDF uploads, and live student queries share the exact
same normalized embedding space — offline, zero extra ports or daemons.

Protocol (one JSON object per line on stdin -> one JSON object per line on stdout):
  {"id": "...", "op": "ping"}
  {"id": "...", "op": "embed_query", "text": "..."}
  {"id": "...", "op": "embed_passages", "texts": ["...", ...]}
  {"id": "...", "op": "chunk_and_embed_pdf", "filePath": "...", "subjectCode": "...", "moduleNumber": 1, "title": "..."}
"""

import json
import os
import re
import sys
import warnings

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
warnings.filterwarnings("ignore")

# Global Python's torchvision install is mismatched with torch; stub it before importing transformers.
sys.modules["torchvision"] = None

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

import numpy as np
import pymupdf
import torch
from transformers import AutoModel, AutoTokenizer

pymupdf.TOOLS.mupdf_display_errors(False)

MODEL_ID = os.environ.get("RAG_EMBED_MODEL", "BAAI/bge-small-en-v1.5")
BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: "
MAX_SEQ_LEN = 512
CHUNK_TARGET_CHARS = 950
CHUNK_OVERLAP_CHARS = 160
CHUNK_MIN_CHARS = 80

_tokenizer = None
_model = None
_device = None


def load_model():
    global _tokenizer, _model, _device
    if _model is not None:
        return
    _device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    _tokenizer = AutoTokenizer.from_pretrained(MODEL_ID, local_files_only=True)
    _model = AutoModel.from_pretrained(MODEL_ID, local_files_only=True)
    _model.eval()
    _model.to(_device)


def encode_texts(texts: list[str], batch_size: int = 32) -> list[list[float]]:
    if not texts:
        return []
    load_model()
    all_vecs = []
    with torch.no_grad():
        for start in range(0, len(texts), batch_size):
            batch = texts[start : start + batch_size]
            encoded = _tokenizer(
                batch,
                padding=True,
                truncation=True,
                max_length=MAX_SEQ_LEN,
                return_tensors="pt",
            ).to(_device)
            output = _model(**encoded)
            # BGE models use CLS pooling + L2 normalization
            cls_emb = output.last_hidden_state[:, 0]
            normed = torch.nn.functional.normalize(cls_emb, p=2, dim=1)
            all_vecs.extend(normed.cpu().numpy().astype(np.float32).tolist())
    return all_vecs


def clean_pdf_text(raw: str) -> str:
    text = raw.replace("\xa0", " ").replace("\x0c", "\n").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[\x00-\x08\x0b\x0e-\x1f\x7f]", "", text)
    # Remove isolated page numbers and common noisy watermark lines
    cleaned_lines = []
    for line in text.split("\n"):
        stripped = line.strip()
        if re.match(r"^\d{1,4}$", stripped):
            continue
        if re.match(r"^(vtucode\.in|vtupulse\.com|azdocuments\.in|downloaded from)", stripped, re.I):
            continue
        cleaned_lines.append(line.rstrip())
    text = "\n".join(cleaned_lines)
    text = re.sub(r"[ \t]{3,}", "  ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def split_text_into_chunks(text: str, target: int = CHUNK_TARGET_CHARS, overlap: int = CHUNK_OVERLAP_CHARS) -> list[str]:
    text = text.strip()
    if len(text) < CHUNK_MIN_CHARS:
        return []
    if len(text) <= target + 150:
        return [text]

    paragraphs = [p.strip() for p in re.split(r"\n\s*\n+", text) if p.strip()]
    if len(paragraphs) <= 1:
        paragraphs = [p.strip() for p in text.split("\n") if p.strip()]

    chunks: list[str] = []
    current = ""
    for para in paragraphs:
        if len(para) > target + 250:
            # Flush current first
            if len(current) >= CHUNK_MIN_CHARS:
                chunks.append(current.strip())
                current = current[-overlap:].strip() if overlap > 0 else ""
            # Split oversized paragraph on sentence boundaries or sliding window
            sentences = re.split(r"(?<=[.!?])\s+", para)
            for sent in sentences:
                sent = sent.strip()
                if not sent:
                    continue
                if len(sent) > target + 250:
                    step = max(200, target - overlap)
                    for i in range(0, len(sent), step):
                        piece = sent[i : i + target].strip()
                        if len(piece) >= CHUNK_MIN_CHARS:
                            chunks.append(piece)
                    current = ""
                elif len(current) + len(sent) + 1 <= target:
                    current = f"{current} {sent}".strip() if current else sent
                else:
                    if len(current) >= CHUNK_MIN_CHARS:
                        chunks.append(current.strip())
                    tail = current[-overlap:].strip() if overlap > 0 and len(current) > overlap else ""
                    current = f"{tail} {sent}".strip() if tail else sent
            continue

        if len(current) + len(para) + 2 <= target:
            current = f"{current}\n\n{para}" if current else para
        else:
            if len(current) >= CHUNK_MIN_CHARS:
                chunks.append(current.strip())
            tail = current[-overlap:].strip() if overlap > 0 and len(current) > overlap else ""
            current = f"{tail}\n\n{para}" if tail else para

    if len(current) >= CHUNK_MIN_CHARS:
        chunks.append(current.strip())
    return chunks


def extract_pdf_chunks(file_path: str, subject_code: str, module_number, title: str):
    doc = pymupdf.open(file_path)
    page_count = len(doc)
    raw_chunks = []
    for page_idx in range(page_count):
        page_num = page_idx + 1
        try:
            text = clean_pdf_text(doc[page_idx].get_text("text"))
        except Exception:
            text = ""
        if len(text) < CHUNK_MIN_CHARS:
            continue
        for piece in split_text_into_chunks(text):
            raw_chunks.append({"pageNumber": page_num, "content": piece})
    doc.close()

    # Cap pathological huge PDFs only if needed? No, teacher notes are reasonable; cap at 600 chunks per single live upload to protect latency
    if len(raw_chunks) > 600:
        raw_chunks = raw_chunks[:600]

    prefix = f"{title} | {subject_code}"
    if module_number:
        prefix += f" Module {module_number}"
    embed_inputs = [f"{prefix}\n{c['content']}" for c in raw_chunks]
    vectors = encode_texts(embed_inputs, batch_size=32) if embed_inputs else []

    for c, vec in zip(raw_chunks, vectors):
        c["embedding"] = vec
    return page_count, raw_chunks


def handle_request(req: dict) -> dict:
    req_id = req.get("id")
    op = req.get("op")
    if op == "ping":
        load_model()
        return {"id": req_id, "ok": True, "model": MODEL_ID, "dim": 384}
    if op == "embed_query":
        text = str(req.get("text") or "").strip()
        if not text:
            return {"id": req_id, "ok": False, "error": "Empty query text"}
        vec = encode_texts([BGE_QUERY_PREFIX + text], batch_size=1)[0]
        return {"id": req_id, "ok": True, "embedding": vec}
    if op == "embed_passages":
        texts = [str(t) for t in (req.get("texts") or [])]
        vecs = encode_texts(texts, batch_size=32)
        return {"id": req_id, "ok": True, "embeddings": vecs}
    if op == "chunk_and_embed_pdf":
        file_path = str(req.get("filePath") or "")
        if not file_path or not os.path.exists(file_path):
            return {"id": req_id, "ok": False, "error": f"PDF not found: {file_path}"}
        page_count, chunks = extract_pdf_chunks(
            file_path,
            str(req.get("subjectCode") or ""),
            req.get("moduleNumber"),
            str(req.get("title") or ""),
        )
        return {"id": req_id, "ok": True, "pageCount": page_count, "chunks": chunks}
    return {"id": req_id, "ok": False, "error": f"Unknown op: {op}"}


def main():
    # Emit readiness signal before lazy model load so spawn doesn't block
    sys.stdout.write(json.dumps({"ready": True, "model": MODEL_ID}) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            resp = handle_request(req)
        except Exception as exc:
            resp = {"id": req_id, "ok": False, "error": str(exc)}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
