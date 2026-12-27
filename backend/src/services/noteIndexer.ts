import crypto from "crypto";
import fs from "fs";
import { prisma } from "../db";
import { chunkAndEmbedPdf, formatVectorLiteral } from "./embeddingService";

export interface NoteIndexResult {
  status: "indexed" | "no_text" | "error";
  documentId: string;
  chunkCount: number;
  pageCount: number;
  message: string;
}

/**
 * Extracts text from a teacher-uploaded PDF note, splits it into overlapping
 * chunks, embeds each chunk with BAAI/bge-small-en-v1.5 (384-dim), and stores
 * the vectors in PostgreSQL pgvector (Document + DocumentChunk).
 */
export async function indexNotePdf(noteId: string): Promise<NoteIndexResult> {
  const note = await prisma.notes.findUnique({ where: { id: noteId } });
  if (!note) {
    throw new Error(`Note not found: ${noteId}`);
  }

  const filePath = note.filePath || "";
  if (!filePath || !fs.existsSync(filePath)) {
    const doc = await prisma.document.upsert({
      where: { noteId: note.id },
      update: {
        title: note.title,
        subjectCode: note.subjectCode,
        moduleNumber: note.moduleNumber,
        fileUrl: note.fileUrl,
        docType: "notes",
        uploadedByTeacherId: note.uploadedByTeacherId,
        indexStatus: "error",
        pageCount: 0,
      },
      create: {
        noteId: note.id,
        title: note.title,
        subjectCode: note.subjectCode,
        moduleNumber: note.moduleNumber,
        fileUrl: note.fileUrl,
        docType: "notes",
        uploadedByTeacherId: note.uploadedByTeacherId,
        indexStatus: "error",
        pageCount: 0,
      },
    });
    return {
      status: "error",
      documentId: doc.id,
      chunkCount: 0,
      pageCount: 0,
      message: "PDF file not found on disk.",
    };
  }

  let contentHash = "";
  try {
    const buf = fs.readFileSync(filePath);
    contentHash = crypto.createHash("sha256").update(buf).digest("hex");
  } catch (err: any) {
    console.error("[noteIndexer] Failed to hash PDF:", err?.message || err);
  }

  const doc = await prisma.document.upsert({
    where: { noteId: note.id },
    update: {
      title: note.title,
      subjectCode: note.subjectCode,
      moduleNumber: note.moduleNumber,
      fileUrl: note.fileUrl,
      docType: "notes",
      uploadedByTeacherId: note.uploadedByTeacherId,
      contentHash: contentHash || null,
      indexStatus: "processing",
    },
    create: {
      noteId: note.id,
      title: note.title,
      subjectCode: note.subjectCode,
      moduleNumber: note.moduleNumber,
      fileUrl: note.fileUrl,
      docType: "notes",
      uploadedByTeacherId: note.uploadedByTeacherId,
      contentHash: contentHash || null,
      indexStatus: "processing",
    },
  });

  try {
    const { pageCount, chunks } = await chunkAndEmbedPdf({
      filePath,
      subjectCode: note.subjectCode,
      moduleNumber: note.moduleNumber,
      title: note.title,
    });

    // Replace any previous chunks for this document atomically
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `DELETE FROM "DocumentChunk" WHERE "sourceDocumentId" = $1`,
        doc.id
      );

      for (let i = 0; i < chunks.length; i++) {
        const ch = chunks[i];
        const chunkId = crypto.randomUUID();
        const vecLiteral = formatVectorLiteral(ch.embedding);
        await tx.$executeRawUnsafe(
          `INSERT INTO "DocumentChunk"
            ("id", "sourceDocumentId", "subjectCode", "moduleNumber", "pageNumber", "content", "embedding", "createdAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7::vector, NOW())`,
          chunkId,
          doc.id,
          note.subjectCode,
          note.moduleNumber,
          ch.pageNumber,
          ch.content,
          vecLiteral
        );
      }

      const finalStatus = chunks.length > 0 ? "indexed" : "no_text";
      await tx.document.update({
        where: { id: doc.id },
        data: { indexStatus: finalStatus, pageCount },
      });
    });

    if (chunks.length === 0) {
      return {
        status: "no_text",
        documentId: doc.id,
        chunkCount: 0,
        pageCount,
        message: "PDF saved for students, but contains no selectable text (possibly scanned/handwritten).",
      };
    }

    return {
      status: "indexed",
      documentId: doc.id,
      chunkCount: chunks.length,
      pageCount,
      message: `Indexed ${chunks.length} vector chunks from ${pageCount} page${pageCount === 1 ? "" : "s"}.`,
    };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.error(`[noteIndexer] Failed to index note ${note.id}:`, msg);
    await prisma.document.update({
      where: { id: doc.id },
      data: { indexStatus: "error" },
    });
    return {
      status: "error",
      documentId: doc.id,
      chunkCount: 0,
      pageCount: 0,
      message: `PDF saved, but vector indexing failed: ${msg}`,
    };
  }
}
