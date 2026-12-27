# AdaptLearn

**AI-Powered Adaptive Learning Platform for VTU Computer Science & Engineering (2022 Scheme, Semesters 3–7)**

AdaptLearn combines **hybrid Retrieval-Augmented Generation (RAG)**, **cognitive memory modeling**, **adaptive study scheduling**, **automated PDF knowledge indexing**, and **proctored assessments** into a unified full-stack platform for students and educators.

---

## Table of Contents

- [Overview](#overview)
- [System Architecture](#system-architecture)
- [Key Features](#key-features)
- [Hybrid RAG & Automated PDF Pipeline](#hybrid-rag--automated-pdf-pipeline)
- [Technology Stack](#technology-stack)
- [Project Structure](#project-structure)
- [API Reference](#api-reference)
- [Getting Started](#getting-started)
- [Demo Accounts](#demo-accounts)
- [Verification & Testing](#verification--testing)
- [License](#license)

---

## Overview

AdaptLearn replaces static, one-size-fits-all study workflows with an intelligent academic workspace aligned to the **Visvesvaraya Technological University (VTU) 2022 Scheme**:

- **Grounded AI Tutor:** Retrieves authoritative course passages from indexed lecture PDFs, syllabus notes, question banks, and previous-year question papers using `pgvector` semantic similarity and full-text search, then synthesizes structured VTU exam-ready answers with mark calibration, citations, interactive quizzes, and compiled SVG diagrams.
- **Cognitive Memory Engine:** Tracks per-topic mastery and retention using **Bayesian Knowledge Tracing (BKT)** and the **Ebbinghaus Forgetting Curve** to highlight at-risk topics and prioritize revisions.
- **Adaptive Study Scheduler:** Generates personalized multi-mode study plans (`3-2-1 Spaced`, `80/20 Pareto`, `Balanced`, and `Exam Crunch`) synchronized with prerequisite topic graphs.
- **Teacher Publishing Pipeline:** Lets faculty upload PDF lecture notes that are immediately validated, stored securely for student preview/download, chunked, embedded into `384`-dimensional vectors, and searchable by the AI tutor.
- **Proctored Assessment Suite:** Supports MCQ and descriptive tests, rubric-assisted grading, manual overrides, and live anti-cheat telemetry auditing.

---

## System Architecture

```mermaid
flowchart TD
    subgraph Client ["Client Layer — Next.js 15 / React 19"]
        SP["Student Portal (Tutor, Notes, Scheduler, Progress, Tests)"]
        TP["Teacher Portal (Notes Publishing, Classes, Tests, Analytics)"]
        MV["Mermaid v12 Diagram Renderer (SVG + Drawing Guide + Code)"]
        PV["Authenticated PDF Stream & Preview Modal"]
    end

    subgraph Server ["API Layer — Express / TypeScript (:8001)"]
        AUTH["JWT Auth & Role-Based Access Control"]
        NOTES["Notes Service (PDF Validation, Streaming & Auto-Indexing)"]
        RAG["Hybrid RAG Engine (pgvector HNSW + PostgreSQL FTS + RRF)"]
        AI["Answer Synthesis, Diagram Intelligence & Grounding"]
        COG["BKT, Forgetting Curve & Adaptive Scheduler"]
        TEST["Assessment & Integrity Telemetry Engine"]
    end

    subgraph Embed ["Embedding & Extraction Worker"]
        PY["Python Worker (PyMuPDF + BAAI/bge-small-en-v1.5, 384-dim)"]
    end

    subgraph Data ["Data & Inference Layer"]
        PG[("PostgreSQL + pgvector 0.8.6\n(HNSW + GIN Indexes)")]
        FS["Secure PDF Disk Storage\n(backend/secure_storage/notes)"]
        LLM["LLM Inference Layer\n(Gemini API · OpenAI API · Ollama)"]
    end

    SP --> AUTH
    TP --> AUTH
    SP --> PV --> NOTES
    SP --> MV

    AUTH --> NOTES
    AUTH --> RAG
    AUTH --> COG
    AUTH --> TEST

    NOTES --> FS
    NOTES --> PY
    PY --> PG

    RAG --> PY
    RAG --> PG
    RAG --> AI
    AI --> LLM

    COG --> PG
    TEST --> PG
```

---

## Key Features

### Student Portal
- **AI Academic Tutor (`/student/tutor`):**
  - Natural-language Q&A with automatic subject, module, question-type, and mark-depth detection (`2M`, `5M`, `10M`, `15M`).
  - Streaming SSE responses with real-time phase tracking (`Understand → Search → Write → Verify`).
  - Clickable PDF source chips that open the referenced lecture note directly at the matched page (`#page=N`).
  - Dynamic **Mermaid v12** diagram generation (flowcharts, ER diagrams, state machines, sequence diagrams) with Visual SVG, Exam Drawing Guide, and Source Code views.
  - Integrated Previous-Year Questions (PYQs), official Model Paper references, and follow-up BKT-tracked quizzes.
  - Persistent multi-session chat history.
- **Academic Notes Repository (`/student/notes`):** Filter notes by Semester (3–7), Subject, and Module with in-app authenticated PDF preview and download.
- **Adaptive Scheduler & Prerequisite Roadmap (`/student/scheduler`, `/student/roadmap`):** Build and switch between multiple study plans using exam dates, daily hours, and pacing strategies (`3-2-1`, `80/20`, `Balanced`, `Crunch`).
- **Progress & Memory Analytics (`/student/progress`):** Ebbinghaus forgetting curves, topic mastery heatmap, behavioral metrics, and prioritized revision queues.
- **Assessments & Assignments (`/student/tests`, `/student/assignments`):** Timed exams with instant evaluation, answer reviews, assignment uploads, and grading feedback.

### Teacher & Admin Portal
- **PDF Notes Publishing (`/teacher/notes`):** Upload verified PDF lecture notes targeted to subjects, modules, or specific classes. Displays live indexing status (`N chunks`, `Scanned / no text`, `Pending`), page count, and one-click re-indexing.
- **Class & Roster Management (`/teacher/classes`):** Organize students by branch, semester, and class section.
- **Test Authoring & Evaluation (`/teacher/tests`):** Author MCQ/descriptive exams mapped to Course Outcomes (COs), inspect submissions, apply manual score overrides, and review student feedback.
- **Analytics & Integrity Ledger (`/teacher/analytics`):** Monitor class performance distributions, student mastery trends, and test integrity flags (tab switches, focus loss, paste events).
- **Assignments (`/teacher/assignments`):** Publish coursework, track student submissions, and post marks and feedback.

---

## Hybrid RAG & Automated PDF Pipeline

### Indexed Corpus Summary

| Metric | Count |
| --- | ---: |
| VTU Subjects (Semesters 3–7) | `26` |
| Syllabus Topics | `395` |
| Syllabus Sub-Topics | `1,035` |
| Stored PDF Notes (`Notes` table) | `316` |
| Indexed Documents (`Document` table) | `670` (`588` indexed, `82` scanned/image-only) |
| Vector Chunks (`DocumentChunk`, `vector(384)`) | **`32,525`** |

Breakdown by source type: `notes` (`316`), `syllabus` (`135`), `knowledge` (`130`), `pyq` (`36`), `textbook` (`22`), `assignment` (`15`), `assessment` (`13`), `qbank` (`3`).

### Retrieval Pipeline
1. **Question Analysis:** Classifies subject code, module (`1–5`), intent (`CONCEPT_EXPLANATION`, `PYQ`, `MODEL_PAPER`, `SYLLABUS`, `CODE`, `FORMULA`, `DIAGRAM`), mark weightage, and multi-part sub-questions.
2. **Dense Vector Search:** Encodes the query offline using `BAAI/bge-small-en-v1.5` (`384`-dim, L2-normalized) and runs cosine similarity search on PostgreSQL `pgvector` using an **HNSW index** (`m=16, ef_construction=64`, `hnsw.iterative_scan = 'relaxed_order'`, `hnsw.ef_search = 100`).
3. **Sparse Full-Text Search:** Runs PostgreSQL `websearch_to_tsquery` ranked via `ts_rank_cd` against a **GIN index** on `DocumentChunk.content`.
4. **Reciprocal Rank Fusion (RRF) & Reranking:** Combines dense and lexical rankings, applies module and source-type weighting, deduplicates passages, and dynamically allocates context budget.
5. **Structured Synthesis & Verification:** Synthesizes retrieved passages into structured JSON sections, validates grounding and sub-question coverage, attaches verified textbook figures or compiled Mermaid diagrams, and generates a follow-up quiz.

### Automated Teacher PDF Upload Flow
1. Validates `%PDF-` magic bytes and enforces a `25 MB` upload cap.
2. Saves the PDF with a sanitized filename inside `backend/secure_storage/notes/` (outside public web root) for role- and semester-authorized streaming.
3. Creates a linked `Document` record (`noteId`, SHA-256 `contentHash`, `pageCount`, `indexStatus`).
4. Extracts page-by-page text with **PyMuPDF**, splits into overlapping semantic chunks (`~950` chars, `160` char overlap), embeds with **`BAAI/bge-small-en-v1.5`**, and inserts `vector(384)` rows into `DocumentChunk`.
5. Deleting a note via `DELETE /api/notes/:id` deletes the file on disk and cascades deletion to its `Document` and `DocumentChunk` records.

---

## Technology Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | Next.js 15, React 19, TypeScript, Tailwind CSS 4, Framer Motion, Recharts, Mermaid 12, Lucide Icons, Axios, Socket.IO Client |
| **Backend** | Node.js, Express 4, TypeScript, Prisma ORM 6, Zod, Multer, JWT, bcryptjs, Helmet, express-rate-limit, Socket.IO |
| **Database** | PostgreSQL 18 with `pgvector 0.8.6` (`vector(384)`), HNSW cosine index, GIN full-text index |
| **Embeddings & PDF** | Python 3, PyMuPDF, Hugging Face `transformers`, PyTorch (`BAAI/bge-small-en-v1.5`, 384-dim) |
| **LLM Inference** | Google Gemini API (multi-key pool), OpenAI API, Local Ollama (`llama3.1:8b`) |

---

## Project Structure

```text
Adaptlearn/
├── backend/
│   ├── prisma/
│   │   ├── schema.prisma               # Relational + pgvector schema (User, Notes, Document, DocumentChunk, ...)
│   │   └── seed.ts                     # Base database seed
│   ├── scripts/
│   │   ├── embedding_worker.py         # Persistent offline BGE-small-en-v1.5 JSON-lines worker
│   │   ├── ingest_all_to_pgvector.py   # Idempotent bulk chunking & embedding pipeline
│   │   └── verify_hybrid_rag.ts        # Multi-subject pgvector retrieval verification
│   ├── src/
│   │   ├── index.ts                    # Express server, security middleware & route mounts
│   │   ├── config.ts                   # Environment configuration
│   │   ├── db.ts                       # Shared Prisma client
│   │   ├── websocket.ts                # Socket.IO server
│   │   ├── middleware/                 # Auth (JWT + RBAC) & security headers
│   │   ├── routes/                     # REST endpoints (ai, notes, documents, tests, planner, ...)
│   │   ├── services/                   # ragService, vectorRagService, embeddingService, noteIndexer,
│   │   │                               # geminiClient, openaiClient, ollamaClient, diagramService,
│   │   │                               # answerSynthesizer, reranker, sourceValidator,
│   │   │                               # groundingValidator, schedulerEngine, forgettingModel, ...
│   │   └── __tests__/                  # Node test runner unit & integration tests
│   ├── .env.example
│   └── package.json
├── frontend/
│   ├── src/
│   │   ├── app/
│   │   │   ├── login/                  # Authentication page
│   │   │   ├── student/                # dashboard, tutor, notes, roadmap, scheduler, progress, tests, assignments
│   │   │   └── teacher/                # dashboard, notes, classes, tests, assignments, analytics
│   │   ├── components/                 # Shared UI, SideNav, RoleGuard, dashboard & scheduler widgets
│   │   └── lib/                        # api client, auth context, cache, subjects, forgetting-curve
│   └── package.json
├── knowledge/                          # Canonical VTU subjects metadata & structured markdown notes
├── DATA/                               # VTU notes, textbooks, question papers & extracted diagrams
├── docs/                               # Detailed architecture & specification documents
├── ml-pipeline/                        # Dataset preparation & fine-tuning utilities
└── README.md
```

---

## API Reference

All routes except `/api/health` and `/api/auth/*` require a valid JWT (`Authorization: Bearer <token>`).

| Base Path | Responsibility |
| --- | --- |
| `/api/health` | Service health & live DB entity counts |
| `/api/auth` | Registration, login, and current user session |
| `/api/ai` | `POST /ask`, `POST /ask/stream` (SSE), `POST /mcq-response` |
| `/api/chat` | Persistent AI tutor sessions and message history |
| `/api/documents` | `GET /` (indexed document list), `GET /stats` (live `pgvector` counts by type/status/subject) |
| `/api/notes` | `POST /` (upload + auto-index PDF), `GET /`, `GET /:id/stream`, `GET /:id/download`, `POST /:id/reindex`, `DELETE /:id` |
| `/api/student` | Student dashboard, submissions, and analytics |
| `/api/teacher` | Teacher dashboard and class analytics |
| `/api/admin` | Administrative endpoints |
| `/api/classes` | Class creation and roster management |
| `/api/assignments` | Assignment publishing, submission, and grading |
| `/api/tests` | Test authoring, timed attempts, evaluation, and integrity flags |
| `/api/learning` · `/api/learning-state` | BKT mastery tracking and study sessions |
| `/api/planner` · `/api/study-plan` | Adaptive study schedule generation and task tracking |
| `/api/roadmap` · `/api/topics` | Subject prerequisite graph and sub-topic progress |
| `/api/vtu` | VTU scheme subjects, modules, and course outcomes |
| `/api/notifications` · `/api/journal` | Notifications and student study journal |

---

## Getting Started

### Prerequisites
- **Node.js** 18+
- **Python** 3.10+ with `pymupdf`, `psycopg2`, `torch`, `transformers`, `numpy`
- **PostgreSQL** 16+ with the **`pgvector`** extension installed
- **Ollama** (optional local runtime for offline inference)

### 1. Configure Environment Variables

Copy `backend/.env.example` to `backend/.env` and configure your secrets (never commit `.env`):

```env
DATABASE_URL="postgresql://postgres:PASSWORD@localhost:5432/adaptlearn_new"
JWT_SECRET="replace-with-strong-random-secret"
PORT=8001
NODE_ENV=development

# Cloud LLM API keys (keep strictly in .env)
GEMINI_API_KEY=""
GEMINI_API_KEY_2=""
GEMINI_API_KEY_3=""
GEMINI_API_KEY_4=""
GEMINI_MODEL="gemini-3.5-flash-lite"
OPENAI_API_KEY=""
OPENAI_MODEL="gpt-4o-mini"

# Primary provider: gemini | openai | ollama
LLM_PROVIDER="gemini"

# Local Ollama configuration
OLLAMA_HOST=127.0.0.1
OLLAMA_PORT=11434
OLLAMA_MODEL=llama3.1:8b
```

### 2. Install Dependencies & Sync Database

```bash
# Backend
cd backend
npm install
npx prisma db push
npx prisma generate
npm run build

# Frontend
cd ../frontend
npm install
```

### 3. Build Vector Index (Idempotent)

Indexes all `Notes` PDFs, `knowledge/*.md` files, `DATA/question_papers/*.md`, and database `Topic`/`SubTopic`/`Assignment`/`Question` records into PostgreSQL `pgvector` and creates the HNSW & GIN indexes. Already-indexed documents are skipped automatically.

```bash
python backend/scripts/ingest_all_to_pgvector.py
```

Optional flags:
- `--subject BCS403` — index a single subject
- `--force` — re-index all documents from scratch

### 4. Run the Application

Start each service in its own terminal:

```bash
# Terminal 1 — Local LLM service (optional)
ollama serve

# Terminal 2 — Backend API (http://localhost:8001)
cd backend
node dist/index.js

# Terminal 3 — Frontend App (http://localhost:3000)
cd frontend
npm run dev
```

Open **http://localhost:3000** in your browser. Health check: **http://localhost:8001/api/health**.

---

## Demo Accounts

| Role | Email | Password |
| --- | --- | --- |
| **Student** (Sem 7, `demo-class-7a`) | `demo.student@adaptlearn.dev` | `Student@123` |
| **Teacher** | `teacher1@adaptlearn.dev` | `Teacher@123` |

---

## Verification & Testing

```bash
# Backend type-check & build
cd backend
npx tsc --noEmit
npm run build

# Unit & security tests
npx tsx --test src/__tests__/ragRetrieval.test.ts src/__tests__/vtuDiagramSpecs.test.ts src/__tests__/notesSecurity.test.ts

# Live multi-subject pgvector retrieval verification
npx tsx scripts/verify_hybrid_rag.ts

# Frontend type-check & tests
cd ../frontend
npx tsc --noEmit
npm test
```

### Inspecting Stored Chunks & Vectors in PostgreSQL

```bash
# Visual table browser (http://localhost:5555)
cd backend && npx prisma studio

# Direct SQL inspection (including 384-dim vectors and indexes)
psql "postgresql://postgres:PASSWORD@localhost:5432/adaptlearn_new" -c \
  'SELECT d.title, c."subjectCode", c."pageNumber", vector_dims(c.embedding) AS dims, LEFT(c.content, 100) AS preview FROM "DocumentChunk" c JOIN "Document" d ON d.id = c."sourceDocumentId" LIMIT 5;'
```

---

## License

Developed as an academic engineering project for the VTU 2022 Scheme CSE curriculum.
