import { Router } from "express";
import { prisma } from "../db";
import { requireAuth } from "../middleware/auth";
import { getRagDbStats } from "../services/vectorRagService";

const router = Router();

router.get("/stats", requireAuth, async (_req, res) => {
  try {
    const stats = await getRagDbStats();
    res.json(stats);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to load RAG stats", detail: err.message });
  }
});

router.get("/", requireAuth, async (_req, res) => {
  try {
    const documents = await prisma.document.findMany({
      include: { _count: { select: { chunks: true } } },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    res.json({ documents });
  } catch (err: any) {
    res.status(500).json({ error: "Failed to load documents", detail: err.message });
  }
});

export default router;
