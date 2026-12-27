import { spawn, ChildProcessWithoutNullStreams } from "child_process";
import crypto from "crypto";
import path from "path";
import readline from "readline";

export interface EmbeddedPdfChunk {
  pageNumber: number;
  content: string;
  embedding: number[];
}

export interface PdfChunkEmbedResult {
  pageCount: number;
  chunks: EmbeddedPdfChunk[];
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const WORKER_SCRIPT = path.resolve(__dirname, "../../scripts/embedding_worker.py");
const PYTHON_BIN = process.env.RAG_PYTHON_BIN || "python";

class EmbeddingWorkerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<void> | null = null;
  private pending = new Map<string, PendingCall>();
  private rl: readline.Interface | null = null;

  private ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }

    this.readyPromise = new Promise<void>((resolve, reject) => {
      const child = spawn(PYTHON_BIN, [WORKER_SCRIPT], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
          HF_HUB_OFFLINE: "1",
          TRANSFORMERS_OFFLINE: "1",
        },
      });
      this.proc = child;
      let isReady = false;

      const startupTimer = setTimeout(() => {
        if (!isReady) {
          this.cleanup(new Error("Embedding worker startup timed out"));
          reject(new Error("Embedding worker startup timed out"));
        }
      }, 30_000);

      this.rl = readline.createInterface({ input: child.stdout });
      this.rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: any;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (msg.ready && !isReady) {
          isReady = true;
          clearTimeout(startupTimer);
          resolve();
          return;
        }
        const entry = msg.id ? this.pending.get(msg.id) : undefined;
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) {
          entry.resolve(msg);
        } else {
          entry.reject(new Error(msg.error || "Embedding worker error"));
        }
      });

      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf-8").trim();
        if (text && !text.includes("Access is denied") && !text.includes("unmanaged installs")) {
          console.warn("[embedding-worker]", text.slice(0, 300));
        }
      });

      child.on("exit", (code) => {
        clearTimeout(startupTimer);
        const err = new Error(`Embedding worker exited with code ${code}`);
        if (!isReady) reject(err);
        this.cleanup(err);
      });

      child.on("error", (err) => {
        clearTimeout(startupTimer);
        if (!isReady) reject(err);
        this.cleanup(err);
      });
    });

    return this.readyPromise;
  }

  private cleanup(err: Error): void {
    this.proc = null;
    this.readyPromise = null;
    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }
    for (const [, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(err);
    }
    this.pending.clear();
  }

  async call<T = any>(payload: Record<string, unknown>, timeoutMs = 120_000): Promise<T> {
    await this.ensureStarted();
    if (!this.proc || this.proc.killed) {
      throw new Error("Embedding worker is not running");
    }
    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Embedding worker call timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc!.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  shutdown(): void {
    if (this.proc && !this.proc.killed) {
      this.proc.kill();
    }
    this.cleanup(new Error("Embedding worker shut down"));
  }
}

const workerClient = new EmbeddingWorkerClient();

const _queryVecCache = new Map<string, number[]>();
const QUERY_CACHE_MAX = 200;

export async function embedQuery(text: string): Promise<number[]> {
  const key = text.trim().toLowerCase();
  const cached = _queryVecCache.get(key);
  if (cached) return cached;

  const res = await workerClient.call<{ embedding: number[] }>(
    { op: "embed_query", text: text.trim() },
    45_000
  );
  if (!Array.isArray(res.embedding) || res.embedding.length !== 384) {
    throw new Error("Invalid embedding dimension returned from worker");
  }
  if (_queryVecCache.size >= QUERY_CACHE_MAX) {
    const oldest = _queryVecCache.keys().next().value;
    if (oldest) _queryVecCache.delete(oldest);
  }
  _queryVecCache.set(key, res.embedding);
  return res.embedding;
}

export async function embedPassages(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const res = await workerClient.call<{ embeddings: number[][] }>(
    { op: "embed_passages", texts },
    120_000
  );
  return res.embeddings;
}

export async function chunkAndEmbedPdf(params: {
  filePath: string;
  subjectCode: string;
  moduleNumber: number | null;
  title: string;
}): Promise<PdfChunkEmbedResult> {
  const res = await workerClient.call<PdfChunkEmbedResult>(
    {
      op: "chunk_and_embed_pdf",
      filePath: params.filePath,
      subjectCode: params.subjectCode,
      moduleNumber: params.moduleNumber,
      title: params.title,
    },
    180_000
  );
  return {
    pageCount: res.pageCount ?? 0,
    chunks: Array.isArray(res.chunks) ? res.chunks : [],
  };
}

export function formatVectorLiteral(vec: number[]): string {
  return `[${vec.map((n) => (Number.isFinite(n) ? n.toFixed(6) : "0")).join(",")}]`;
}

export function shutdownEmbeddingWorker(): void {
  workerClient.shutdown();
}
