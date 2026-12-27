import { prisma } from "../db";
import { embedQuery, formatVectorLiteral } from "./embeddingService";

export interface VectorChunkHit {
  id: string;
  documentId: string;
  title: string;
  subjectCode: string;
  moduleNumber: number | null;
  pageNumber: number | null;
  fileUrl: string;
  docType: string;
  content: string;
  vectorSimilarity: number;
  lexicalRank: number;
  rrfScore: number;
  isTeacherNote: boolean;
}

interface RawChunkRow {
  id: string;
  documentId: string;
  title: string;
  subjectCode: string;
  moduleNumber: number | null;
  pageNumber: number | null;
  fileUrl: string;
  docType: string;
  noteId: string | null;
  content: string;
  score: number;
}

const RRF_K = 60;
const MIN_VECTOR_SIMILARITY = 0.42;
const CROSS_SUBJECT_MIN_SIMILARITY = 0.66;

function buildFtsQuery(question: string): string {
  const cleaned = question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .slice(0, 14);
  return cleaned.join(" ");
}

async function runDenseSearch(
  vecLiteral: string,
  subjectCode: string | null,
  limit: number
): Promise<RawChunkRow[]> {
  // pgvector 0.8+: enable iterative HNSW scan inside a transaction so
  // subject-filtered queries never starve when a subject is a small % of chunks.
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL hnsw.ef_search = 100`);
    await tx.$executeRawUnsafe(`SET LOCAL hnsw.iterative_scan = 'relaxed_order'`);
    if (subjectCode) {
      return tx.$queryRawUnsafe<RawChunkRow[]>(
        `SELECT
           c.id,
           c."sourceDocumentId" AS "documentId",
           d.title,
           c."subjectCode",
           c."moduleNumber",
           c."pageNumber",
           d."fileUrl",
           d."docType",
           d."noteId",
           c.content,
           (1 - (c.embedding <=> $1::vector))::float8 AS score
         FROM "DocumentChunk" c
         JOIN "Document" d ON d.id = c."sourceDocumentId"
         WHERE c."subjectCode" = $2
         ORDER BY c.embedding <=> $1::vector
         LIMIT $3`,
        vecLiteral,
        subjectCode,
        limit
      );
    }
    return tx.$queryRawUnsafe<RawChunkRow[]>(
      `SELECT
         c.id,
         c."sourceDocumentId" AS "documentId",
         d.title,
         c."subjectCode",
         c."moduleNumber",
         c."pageNumber",
         d."fileUrl",
         d."docType",
         d."noteId",
         c.content,
         (1 - (c.embedding <=> $1::vector))::float8 AS score
       FROM "DocumentChunk" c
       JOIN "Document" d ON d.id = c."sourceDocumentId"
       ORDER BY c.embedding <=> $1::vector
       LIMIT $2`,
      vecLiteral,
      limit
    );
  });
}

async function runLexicalSearch(
  ftsText: string,
  subjectCode: string | null,
  limit: number
): Promise<RawChunkRow[]> {
  if (!ftsText) return [];
  if (subjectCode) {
    return prisma.$queryRawUnsafe<RawChunkRow[]>(
      `SELECT
         c.id,
         c."sourceDocumentId" AS "documentId",
         d.title,
         c."subjectCode",
         c."moduleNumber",
         c."pageNumber",
         d."fileUrl",
         d."docType",
         d."noteId",
         c.content,
         ts_rank_cd(to_tsvector('english', c.content), websearch_to_tsquery('english', $1))::float8 AS score
       FROM "DocumentChunk" c
       JOIN "Document" d ON d.id = c."sourceDocumentId"
       WHERE c."subjectCode" = $2
         AND to_tsvector('english', c.content) @@ websearch_to_tsquery('english', $1)
       ORDER BY score DESC
       LIMIT $3`,
      ftsText,
      subjectCode,
      limit
    );
  }
  return prisma.$queryRawUnsafe<RawChunkRow[]>(
    `SELECT
       c.id,
       c."sourceDocumentId" AS "documentId",
       d.title,
       c."subjectCode",
       c."moduleNumber",
       c."pageNumber",
       d."fileUrl",
       d."docType",
       d."noteId",
       c.content,
       ts_rank_cd(to_tsvector('english', c.content), websearch_to_tsquery('english', $1))::float8 AS score
     FROM "DocumentChunk" c
     JOIN "Document" d ON d.id = c."sourceDocumentId"
     WHERE to_tsvector('english', c.content) @@ websearch_to_tsquery('english', $1)
     ORDER BY score DESC
     LIMIT $2`,
    ftsText,
    limit
  );
}

function fuseResults(
  denseRows: RawChunkRow[],
  lexicalRows: RawChunkRow[],
  preferredModule?: number,
  minSim: number = MIN_VECTOR_SIMILARITY
): VectorChunkHit[] {
  const byId = new Map<string, VectorChunkHit>();

  denseRows.forEach((row, idx) => {
    if (row.score < minSim) return;
    const rankScore = 1 / (RRF_K + idx + 1);
    byId.set(row.id, {
      id: row.id,
      documentId: row.documentId,
      title: row.title,
      subjectCode: row.subjectCode,
      moduleNumber: row.moduleNumber,
      pageNumber: row.pageNumber,
      fileUrl: row.fileUrl,
      docType: row.docType,
      content: row.content,
      vectorSimilarity: row.score,
      lexicalRank: 0,
      rrfScore: rankScore * 1.25,
      isTeacherNote: Boolean(row.noteId),
    });
  });

  lexicalRows.forEach((row, idx) => {
    const lexScore = 1 / (RRF_K + idx + 1);
    const existing = byId.get(row.id);
    if (existing) {
      existing.lexicalRank = row.score;
      existing.rrfScore += lexScore;
    } else if (row.score >= 0.04) {
      byId.set(row.id, {
        id: row.id,
        documentId: row.documentId,
        title: row.title,
        subjectCode: row.subjectCode,
        moduleNumber: row.moduleNumber,
        pageNumber: row.pageNumber,
        fileUrl: row.fileUrl,
        docType: row.docType,
        content: row.content,
        vectorSimilarity: 0,
        lexicalRank: row.score,
        rrfScore: lexScore * 0.9,
        isTeacherNote: Boolean(row.noteId),
      });
    }
  });

  const hits = Array.from(byId.values());
  for (const h of hits) {
    if (preferredModule && h.moduleNumber === preferredModule) {
      h.rrfScore *= 1.12;
    }
    if (h.docType === "qbank") {
      h.rrfScore *= 1.08;
    } else if (h.isTeacherNote) {
      h.rrfScore *= 1.05;
    }
  }

  hits.sort((a, b) => b.rrfScore - a.rrfScore || b.vectorSimilarity - a.vectorSimilarity);
  return hits;
}

/**
 * Hybrid pgvector + full-text RRF search over DocumentChunk.
 * Falls back to cross-subject search if the scoped query has insufficient hits
 * or the subjectCode is "GENERAL".
 */
export async function hybridVectorSearch(params: {
  question: string;
  subjectCode: string;
  moduleNumber?: number;
  limit?: number;
  allowCrossSubjectFallback?: boolean;
}): Promise<VectorChunkHit[]> {
  const { question, subjectCode, moduleNumber, limit = 8, allowCrossSubjectFallback = true } = params;
  const trimmed = question.trim();
  if (!trimmed) return [];

  const vec = await embedQuery(trimmed);
  const vecLiteral = formatVectorLiteral(vec);
  const ftsQuery = buildFtsQuery(trimmed);

  const isScoped = Boolean(subjectCode && subjectCode !== "GENERAL");
  let hits: VectorChunkHit[] = [];

  if (isScoped) {
    const [dense, lexical] = await Promise.all([
      runDenseSearch(vecLiteral, subjectCode, 20),
      runLexicalSearch(ftsQuery, subjectCode, 20),
    ]);
    hits = fuseResults(dense, lexical, moduleNumber, MIN_VECTOR_SIMILARITY);
  }

  if ((!isScoped || hits.length === 0) && allowCrossSubjectFallback) {
    const [dense, lexical] = await Promise.all([
      runDenseSearch(vecLiteral, null, 20),
      runLexicalSearch(ftsQuery, null, 15),
    ]);
    const crossHits = fuseResults(dense, lexical, undefined, CROSS_SUBJECT_MIN_SIMILARITY);
    if (crossHits.length > 0) {
      hits = crossHits;
    }
  }

  // Deduplicate near-identical snippets
  const seen = new Set<string>();
  const unique: VectorChunkHit[] = [];
  for (const h of hits) {
    const sig = h.content.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 140);
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(h);
    if (unique.length >= limit) break;
  }
  return unique;
}

export async function getRagDbStats() {
  const [totalDocs, totalChunks, totalNotes, byDocType, byStatus, bySubject] = await Promise.all([
    prisma.document.count(),
    prisma.documentChunk.count(),
    prisma.notes.count(),
    prisma.document.groupBy({ by: ["docType"], _count: { id: true } }),
    prisma.document.groupBy({ by: ["indexStatus"], _count: { id: true } }),
    prisma.$queryRawUnsafe<{ subjectCode: string; chunks: bigint }[]>(
      `SELECT "subjectCode", COUNT(*) AS chunks
       FROM "DocumentChunk"
       GROUP BY "subjectCode"
       ORDER BY "subjectCode"`
    ),
  ]);

  return {
    totalDocuments: totalDocs,
    totalChunks,
    totalNotes,
    documentsByType: Object.fromEntries(byDocType.map((r) => [r.docType, r._count.id])),
    documentsByStatus: Object.fromEntries(byStatus.map((r) => [r.indexStatus, r._count.id])),
    chunksBySubject: Object.fromEntries(bySubject.map((r) => [r.subjectCode, Number(r.chunks)])),
  };
}
