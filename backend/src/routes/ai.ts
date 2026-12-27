import { Router } from "express";
import { z } from "zod";
import https from "https";
import fs from "fs";
import path from "path";
import { prisma } from "../db";
import { requireAuth, AuthRequest } from "../middleware/auth";
import rateLimit from "express-rate-limit";
import { executeHybridRAG, retrieveKnowledgeCandidates, retrievePYQs } from "../services/ragService";
import { sanitizeAndEnrichAnswer, StructuredAnswer } from "../services/answerSynthesizer";
import { applyVerifiedSolutions } from "../services/verifiedSolutions";
import { validateGrounding, validateRequirementCoverage, GroundingValidationResult } from "../services/groundingValidator";
import { generateCuratedTopicQuestions } from "../services/quizSynthesizer";
import { analyzeQuestion, QuestionAnalysis, isConversationalQuery } from "../services/questionAnalyzer";
import { rerankCandidates, allocateDynamicContext } from "../services/reranker";
import { resolveDiagramDecision, DiagramDecision } from "../services/diagramService";
import { isCodeQuestion, resolveCodePipeline } from "../services/codePipeline";
import { retrieveFormulaForQuery } from "../services/formulaService";
import { evaluateConceptCompleteness } from "../services/completenessValidator";
import { geminiChat } from "../services/geminiClient";
import { openaiChat } from "../services/openaiClient";

const router = Router();
const aiLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });

// ── LLM provider config (keys live strictly in backend/.env) ─────────────────

// ── Query Deconstruction for Combined / Multi-Part Student Questions ─────────
export interface DeconstructedPrompt {
  isMultiPart: boolean;
  requestsDefinition: boolean;
  requestsDifferences: boolean;
  requestsTypes: boolean;
  requestsWorking: boolean;
  requestsDiagram: boolean;
  subQuestionsSummary: string[];
  cleanTopicName: string;
}

export function deconstructStudentPrompt(question: string): DeconstructedPrompt {
  const q = question.toLowerCase();

  const requestsDefinition  = /\b(define|definition|what is|meaning of|explain the concept)\b/i.test(q);
  const requestsDifferences = /\b(diffrent|difference|differences|differentiate|distinguish|compare|versus|vs)\b/i.test(q);
  const requestsTypes       = /\b(types|list different|categories|classification|kinds|classify|varieties|models)\b/i.test(q);
  const requestsWorking     = /\b(how it works|working|architecture|operational flow|steps|mechanism|process)\b/i.test(q);
  const requestsDiagram     = /\b(diagram|diagramm|digramm|diageram|flowchart|sketch|neat sketch|draw|figure)\b/i.test(q);

  const subQuestionsSummary: string[] = [];
  if (requestsDefinition)  subQuestionsSummary.push("Formal Definition & Governing Objective");
  if (requestsTypes)       subQuestionsSummary.push("Types, Classification & Primary Categories");
  if (requestsWorking)     subQuestionsSummary.push("Step-by-Step Architecture & Operational Mechanism");
  if (requestsDifferences) subQuestionsSummary.push("Key Differences & Technical Comparison");
  if (requestsDiagram)     subQuestionsSummary.push("Dedicated Flowchart / Architecture Diagram");

  const isMultiPart = subQuestionsSummary.length >= 2;

  let cleanTopic = question
    .replace(/\b(define|what is|explain|describe|discuss|say the diffrent of|difference between|differences between|list diffrent types of|types of|with diagram|with digramm|and draw|neat diagram|neat sketch)\b/gi, "")
    .replace(/[?,.:;!]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleanTopic || cleanTopic.length < 3) cleanTopic = question;

  return {
    isMultiPart,
    requestsDefinition,
    requestsDifferences,
    requestsTypes,
    requestsWorking,
    requestsDiagram,
    subQuestionsSummary,
    cleanTopicName: cleanTopic.slice(0, 80),
  };
}

// ── Question-Type Classifier (Task 12) ────────────────────────────────────────
export function detectQuestionType(question: string): string {
  const q = question.toLowerCase();
  if (/\b(define|definition|what is|meaning of|state the concept)\b/i.test(q)) return "definition";
  if (/\b(difference|differences|differentiate|distinguish|compare|versus|vs)\b/i.test(q)) return "compare";
  if (/\b(algorithm|pseudo-code|pseudocode|procedure|steps to)\b/i.test(q)) return "algorithm";
  if (/\b(calculate|compute|solve|derive|numerical|find the value)\b/i.test(q)) return "numerical";
  if (/\b(architecture|pin diagram|block diagram|internal structure)\b/i.test(q)) return "architecture";
  if (/\b(list|name|enumerate|mention)\b/i.test(q)) return "list";
  return "explain";
}

function normalizeAiMermaid(raw?: string): string {
  if (!raw) return "";
  return raw
    .replace(/\\n/g, "\n")
    .replace(/^```(?:mermaid)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/\(\(\["([^"]*)"\]\)\)/g, '((("$1")))')
    .replace(/\[\["\[\[([^\]]+)\]\]\s*([^"]*)"\]\]/g, '[["$1 $2"]]')
    .replace(/\{\{"<<([^>]+)>>\s*([^"]*)"\}\}/g, '{{"$1 $2"}}')
    .trim();
}

function isUsableAiMermaid(code: string): boolean {
  if (!code || code.length < 25) return false;
  const hasHeader = /^\s*(flowchart|graph|erDiagram|sequenceDiagram|classDiagram|stateDiagram|stateDiagram-v2|mindmap|pie|gantt)\b/m.test(code);
  const hasEdge = /-->|---|===|-\.->|<-->|\|\|--|--o\{|\}o--|--\||:>>|->/.test(code);
  // Reject trivial 1-edge placeholder diagrams like "A --> B"
  const lines = code.split("\n").map((l) => l.trim()).filter(Boolean);
  return hasHeader && (hasEdge || /^\s*(erDiagram|mindmap|pie)\b/m.test(code)) && lines.length >= 3;
}

// Prefer the AI model's own custom Mermaid diagram whenever there is no curated
// template (generic fallback) or the student asked for a specific diagram; use
// the curated template when the model omitted or emitted a trivial diagram.
function applyDiagramDecision(candidate: StructuredAnswer, decision: DiagramDecision) {
  const aiCode = normalizeAiMermaid(candidate.ai_diagram?.mermaid_code);
  const aiDiagramValid = isUsableAiMermaid(aiCode);
  const spec = decision.generatedDiagram;

  if (aiDiagramValid && (!spec || spec.isGenericFallback)) {
    candidate.ai_diagram = {
      title: candidate.ai_diagram?.title || spec?.title || `${candidate.topic || "Topic"} Diagram`,
      mermaid_code: aiCode,
      exam_sketch_guide:
        candidate.ai_diagram?.exam_sketch_guide ||
        spec?.drawingGuide ||
        "Sketch each node and labeled connection neatly in your VTU answer sheet.",
    };
    return;
  }

  if (!spec) {
    if (aiDiagramValid) {
      candidate.ai_diagram = {
        title: candidate.ai_diagram?.title || `${candidate.topic || "Topic"} Diagram`,
        mermaid_code: aiCode,
        exam_sketch_guide:
          candidate.ai_diagram?.exam_sketch_guide ||
          "Sketch each node and labeled connection neatly in your VTU answer sheet.",
      };
    }
    return;
  }

  const caption = (decision.sourceDiagram?.caption || "").replace(/\s+/g, " ").trim().slice(0, 140);
  // The diagram map contains noisy non-caption text; only cite real figure captions.
  const sourceRef = decision.useSourceDiagram && /^(fig|figure)\b/i.test(caption)
    ? `Also refer to the prescribed textbook figure: ${caption}. `
    : "";
  candidate.ai_diagram = {
    title: spec.title,
    mermaid_code: normalizeAiMermaid(spec.mermaidCode),
    exam_sketch_guide: `${sourceRef}${spec.drawingGuide}`,
  };
}

// ── Grounded Ollama System Prompt (Task 11) ───────────────────────────────────
const SYSTEM = `You are AdaptLearn, an authoritative Visvesvaraya Technological University (VTU) examination tutor.

Answer the student's question using the supplied syllabus knowledge context.
The supplied context is the authoritative educational source for this answer.

Strict Rules:
- The supplied syllabus context is the primary source. If it omits a detail a sub-question requires, use standard, well-established textbook facts and methods to complete that sub-question (for example normalization definitions, TCP mechanisms, or arithmetic).
- Do NOT invent citations, exam years, source names, or claims that a topic appeared in a paper.
- Do NOT add generic filler (such as "Structural Modularity", "Deterministic Control", "Initialization & Ingestion", or generic software engineering terminology).
- Do NOT create sections merely to make the answer longer.
- For calculation questions, show every formula, substitution, and final numeric result in the text. Never describe a calculation without the numbers.
- Mark-Based Depth Rules:
  * 2 Marks: Provide a crisp definition and 1-2 key points only. Keep concise.
  * 5 Marks: Provide definition, structured explanation, main types/steps, and an example.
  * 10 Marks: Provide introduction, detailed explanation of all components/types, examples, diagram/table, and concise conclusion.
  * 15 Marks: Provide comprehensive breakdown including definition, mechanism, components, examples, comparison, and exam strategy.
- Question-Wording Rules:
  * "Define": Focus on definition, meaning, and a concise example if useful.
  * "Explain" / "Describe": Structured explanation, features, mechanism, example, and diagram where relevant.
  * "Compare" / "Differentiate": Parameter-by-parameter contrast or comparative table.
  * "With diagram": Diagram is mandatory if relevant.
- PYQ and Exam Rules:
  * Do NOT invent exam years or claim topics were asked unless confirmed in PREVIOUS YEAR QUESTIONS.
  * Keep Model Paper questions distinct from Previous Year Questions.
- Sub-Question Rules:
  * When [MANDATORY QUESTION REQUIREMENTS] is present, cover every listed requirement in its own section or numbered point.
  * Never silently omit a sub-question; if a requested sub-part cannot be answered from the context, say so explicitly.
- If the supplied context does not contain enough information, explicitly state in the text that the available source material is insufficient.
- Prefer factual correctness and syllabus fidelity over verbosity.
- Write in clear, student-friendly VTU examination style.

Required JSON Structure:
{
  "question": string,
  "subject_code": string,
  "topic": string,
  "module": integer (1-5),
  "marks": integer,
  "co_reference": string,
  "sections": [
    {"type": "definition" | "explanation" | "how_it_works" | "example" | "comparison" | "conclusion", "heading": string, "text": string}
  ],
  "ai_diagram": {
    "title": "Clean diagram title",
    "mermaid_code": "Valid Mermaid v11/v12 code (e.g. flowchart TD, erDiagram, sequenceDiagram, stateDiagram-v2). ALWAYS double-quote node labels containing spaces, parentheses, or braces, e.g. A[\"Label (Info)\"]. Never use (([\"...\"])) — use (((\"...\"))) for double circle or ([\"...\"] ) for stadium. Define every classDef you reference.",
    "exam_sketch_guide": "Step-by-step exam sheet drawing instructions"
  }
}
Output ONLY the JSON object. No markdown code blocks, no text outside.`;

// ── Local Ollama caller — shared streaming client (keep-alive, single-slot
//    generation queue, abort propagation, no destructive 25s timeout) ─────────
import { ollamaGenerate } from "../services/ollamaClient";

const FALLBACK_SYSTEM = `You are AdaptLearn, an authoritative Visvesvaraya Technological University (VTU) examination tutor (2022 Scheme, CSE).

No exact chunk from the local indexed PDFs matched the student's query, so answer directly using accurate, well-established VTU / Computer Science textbook knowledge.

Strict Rules:
- Give a complete, clear, technically accurate, student-friendly VTU examination answer.
- Cover every part of the student's question explicitly (especially when [MANDATORY QUESTION REQUIREMENTS] is present).
- Follow the requested mark depth (2M: concise definition + key points; 5M: definition + explanation + example; 10M/15M: detailed breakdown + working + comparison/table + conclusion).
- For calculations or numericals, show every formula, substitution, and final numeric answer.
- Do NOT invent exam years, paper citations, PDF page numbers, or claims that a question appeared in a specific past paper.
- Do NOT add generic filler.
- If the question is completely outside computer science/engineering/VTU academics, still answer concisely and politely from general knowledge while noting it is outside the VTU CSE syllabus.

Required JSON Structure:
{
  "question": string,
  "subject_code": string,
  "topic": string,
  "module": integer (1-5),
  "marks": integer,
  "co_reference": string,
  "sections": [
    {"type": "definition" | "explanation" | "how_it_works" | "example" | "comparison" | "conclusion", "heading": string, "text": string}
  ],
  "ai_diagram": {
    "title": "Clean diagram title",
    "mermaid_code": "Valid Mermaid v11/v12 code (e.g. flowchart TD, erDiagram, sequenceDiagram, stateDiagram-v2). ALWAYS double-quote node labels containing spaces, parentheses, or braces, e.g. A[\"Label (Info)\"]. Never use (([\"...\"])) — use (((\"...\"))) for double circle or ([\"...\"] ) for stadium. Define every classDef you reference.",
    "exam_sketch_guide": "Step-by-step exam sheet drawing instructions"
  }
}
Output ONLY the JSON object. No markdown code blocks, no text outside.`;

// ── Multi-Tier Resilient LLM Invoker ──────────────────────────────────────────
// Order (default): Gemini API (auto-failover across keys 1..N) → OpenAI API → Local Ollama.
// Set LLM_PROVIDER=openai or LLM_PROVIDER=ollama to change the primary tier.
// Always used AFTER RAG retrieval: arranges retrieved chunks when found, or
// answers directly from VTU knowledge when RAG finds no exact match.
async function callLLM(
  messages: { role: string; content: string }[],
  opts: { onToken?: (t: string) => void; signal?: AbortSignal } = {}
): Promise<string> {
  const providerPref = (process.env.LLM_PROVIDER || "").toLowerCase();
  const hasGemini = Boolean(
    (
      process.env.GEMINI_API_KEY ||
      process.env.GEMINI_API_KEY_2 ||
      process.env.GEMINI_API_KEY_3 ||
      process.env.GEMINI_API_KEY_4 ||
      process.env.GEMINI_API_KEYS ||
      ""
    ).trim()
  );
  const hasOpenAI = Boolean((process.env.OPENAI_API_KEY || "").trim());

  const tryGemini = async (): Promise<string | null> => {
    if (!hasGemini || opts.signal?.aborted) return null;
    try {
      const raw = await geminiChat(messages, 18_000);
      if (raw && raw.trim().length > 50) {
        opts.onToken?.(raw);
        return raw;
      }
    } catch (err) {
      console.warn(
        "[LLM] Gemini API pool unavailable, falling back:",
        err instanceof Error ? err.message : String(err)
      );
    }
    return null;
  };

  const tryOpenAI = async (): Promise<string | null> => {
    if (!hasOpenAI || opts.signal?.aborted) return null;
    try {
      const raw = await openaiChat(messages, 25_000);
      if (raw && raw.trim().length > 50) {
        opts.onToken?.(raw);
        return raw;
      }
    } catch (err) {
      console.warn(
        "[LLM] OpenAI API unavailable, falling back:",
        err instanceof Error ? err.message : String(err)
      );
    }
    return null;
  };

  let emittedAny = false;
  const wrappedOnToken = opts.onToken
    ? (t: string) => {
        emittedAny = true;
        opts.onToken!(t);
      }
    : undefined;

  const tryOllama = async (): Promise<string | null> => {
    try {
      const raw = await ollamaGenerate(messages, {
        temperature: 0.25,
        numCtx: 3072,
        numPredict: 1200,
        onToken: wrappedOnToken,
        signal: opts.signal,
      });
      if (raw && raw.trim().length > 50) return raw;
      if (emittedAny) return raw;
    } catch (err) {
      if (emittedAny || opts.signal?.aborted) throw err;
      console.warn(
        "[LLM] Ollama unavailable, falling back:",
        err instanceof Error ? err.message : String(err)
      );
    }
    return null;
  };

  const tiers =
    providerPref === "ollama"
      ? [tryOllama, tryGemini, tryOpenAI]
      : providerPref === "openai"
        ? [tryOpenAI, tryGemini, tryOllama]
        : [tryGemini, tryOpenAI, tryOllama];

  for (const runTier of tiers) {
    const result = await runTier();
    if (result) return result;
  }

  return "";
}

function parseJsonAnswer(raw: string): any {
  const cleaned = raw.replace(/```(?:json)?|```/g, "").trim();
  try { return JSON.parse(cleaned); } catch { /* fall through */ }
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) {
    try { return JSON.parse(m[0]); } catch { /* fall through */ }
  }
  return null;
}

// ── BKT helper ────────────────────────────────────────────────────────────────
function bktUpdate(mastery: number, correct: boolean): number {
  const pLearn = 0.1, pGuess = 0.25, pSlip = 0.1;
  const p = mastery * (1 - pSlip) + (1 - mastery) * pGuess;
  let pKnown = correct
    ? (mastery * (1 - pSlip)) / p
    : (mastery * pSlip) / (1 - p);
  pKnown = Math.min(1, Math.max(0, pKnown));
  return pKnown + (1 - pKnown) * pLearn;
}

// ── POST /api/ai/ask (+ /ask/stream) — shared pipeline ───────────────────────
interface AskInput {
  question: string;
  subjectCode?: string;
  moduleNumber?: number;
  marks?: number;
}

interface AskHooks {
  onToken?: (t: string) => void;
  signal?: AbortSignal;
  onPhase?: (phase: string, info: Record<string, unknown>) => void;
}

async function runAskPipeline(input: AskInput, hooks: AskHooks = {}): Promise<Record<string, unknown>> {
  const t0 = Date.now();
  const { question, subjectCode, moduleNumber, marks } = z.object({
    question:     z.string().min(2).max(2000),
    subjectCode:  z.string().min(1).optional().default("GENERAL"),
    moduleNumber: z.number().int().min(1).optional(),
    marks:        z.number().int().optional(),
  }).parse(input);

    // 1. Phase 4 Question Analyzer (Task 2 & 3)
    const analysis = analyzeQuestion(question, subjectCode, moduleNumber, marks);
    const resolvedSubject = analysis.subject;
    const qType = analysis.questionType;
    const detectedMarks = marks ?? analysis.detectedMarks;

    // Ambiguity Handling (Task 24 & 25)
    if (analysis.isAmbiguous) {
      console.log(`[RAG /ask] Ambiguous query detected: "${question}"`);
      return {
        answer: {
          question,
          subject_code: resolvedSubject,
          topic: analysis.topic,
          module: analysis.module,
          marks: detectedMarks,
          co_reference: `CO${analysis.module}`,
          sections: [
            {
              type: "ambiguous_query",
              heading: "Query Clarification Needed",
              text: analysis.ambiguityReason || "This topic is taught across multiple VTU subjects. Please select a specific subject or specify the curriculum context.",
              key_terms: [analysis.topic],
            },
          ],
        },
        retrievedChunks: [],
        diagrams: [],
        pyqList: [],
        previousYearQuestions: [],
        modelPaperQuestions: [],
        isImportantTopic: false,
        importanceSummary: "Query is ambiguous; please clarify subject context.",
        followUpQuiz: { topicId: null, questions: [] },
        groundingValidation: { valid: true, score: 1.0, unsupportedClaims: [] },
        retrievalConfidence: "NONE",
        questionAnalysis: analysis,
      };
    }

    // 1b. Basic Conversational Router (Master Prompt Sections 28 & 58)
    if (analysis.intent === "CONVERSATIONAL" || isConversationalQuery(question)) {
      const conversationalResponse: StructuredAnswer = {
        question,
        subject_code: "GENERAL",
        topic: "AdaptLearn Assistant",
        module: 1,
        marks: 2,
        co_reference: "GENERAL",
        sections: [
          {
            type: "definition",
            heading: "AdaptLearn — VTU Educational Assistant",
            text: "Hello! I am AdaptLearn, your dedicated Visvesvaraya Technological University (VTU) CSE educational assistant for the 2022 Scheme. I can help you with module explanations, textbook references, past university exam questions (PYQs), model question papers, and architecture diagrams across Semesters 3 to 7. What topic or exam question would you like to explore?",
            key_terms: ["AdaptLearn", "VTU 2022 Scheme", "Computer Science"],
          },
        ],
      };

      return {
        answer: conversationalResponse,
        retrievedChunks: [],
        diagrams: [],
        pyqList: [],
        previousYearQuestions: [],
        modelPaperQuestions: [],
        isImportantTopic: false,
        importanceSummary: "Conversational Query",
        followUpQuiz: { topicId: null, questions: [] },
        groundingValidation: { valid: true, score: 1.0, unsupportedClaims: [] },
        provenance: ["AdaptLearn Virtual Assistant"],
        retrievalConfidence: "HIGH",
        questionAnalysis: analysis,
      };
    }

    // 1c. Official Syllabus / Curriculum Query Router (Master Prompt Section 56)
    if (analysis.intent === "SYLLABUS") {
      const masterPath = path.resolve(__dirname, "../../../knowledge/vtu_2022_scheme_master.json");
      let subjectEntry: any = null;
      if (fs.existsSync(masterPath)) {
        try {
          const masterData = JSON.parse(fs.readFileSync(masterPath, "utf-8"));
          subjectEntry = masterData.subjects?.find((s: any) => s.code === resolvedSubject);
        } catch {}
      }

      if (subjectEntry && subjectEntry.modules) {
        const moduleSections = Object.entries(subjectEntry.modules).map(([num, title]) => ({
          type: "explanation" as const,
          heading: `Module ${num}: ${title}`,
          text: `Prescribed syllabus unit for ${resolvedSubject} (${subjectEntry.name}), Semester ${subjectEntry.semester}. Covers fundamental mechanisms, formulas, and examination topics.`,
          key_terms: [String(title)],
        }));

        const syllabusAnswer: StructuredAnswer = {
          question,
          subject_code: resolvedSubject,
          topic: `${subjectEntry.name} Curriculum`,
          module: 1,
          marks: 10,
          co_reference: "CO1",
          sections: [
            {
              type: "definition",
              heading: `${resolvedSubject} — Official VTU 2022 Scheme Syllabus`,
              text: `${subjectEntry.name} is a ${subjectEntry.category.toUpperCase()} course carrying ${subjectEntry.credits} credits in Semester ${subjectEntry.semester} of the VTU 2022 Scheme curriculum. Below is the official 5-module syllabus breakdown:`,
              key_terms: [resolvedSubject, subjectEntry.name, "VTU 2022 Scheme"],
            },
            ...moduleSections,
          ],
        };

        return {
          answer: syllabusAnswer,
          retrievedChunks: [],
          diagrams: [],
          pyqList: [],
          previousYearQuestions: [],
          modelPaperQuestions: [],
          isImportantTopic: true,
          importanceSummary: `Official VTU Syllabus: 5 Modules for ${resolvedSubject}`,
          followUpQuiz: { topicId: null, questions: [] },
          groundingValidation: { valid: true, score: 1.0, unsupportedClaims: [] },
          provenance: ["VTU 2022 Scheme Master Curriculum"],
          retrievalConfidence: "HIGH",
          questionAnalysis: analysis,
        };
      }
    }

    // 1d. Specialized PYQ Query Router (Master Prompt Sections 19, 20, 21, 53)
    if (analysis.intent === "PYQ") {
      const pyqData = retrievePYQs(resolvedSubject, question);
      const questionsToDisplay = pyqData.previousYearQuestions.length > 0 ? pyqData.previousYearQuestions : pyqData.pyqList;

      if (questionsToDisplay.length > 0) {
        const qSections = questionsToDisplay.map((p, idx) => ({
          type: "explanation" as const,
          heading: `${idx + 1}. ${p.paper} (${p.marks || 10} Marks — Module ${p.moduleNumber || analysis.module})`,
          text: p.question,
          key_terms: [p.paper, `${p.marks || 10}M`, p.level || "L2"],
        }));

        const pyqAnswer: StructuredAnswer = {
          question,
          subject_code: resolvedSubject,
          topic: `${analysis.topic} Exam Questions`,
          module: analysis.module,
          marks: 10,
          co_reference: `CO${analysis.module}`,
          sections: [
            {
              type: "definition",
              heading: `Previous Year VTU Exam Questions — ${resolvedSubject} (${analysis.topic})`,
              text: `Below are verified previous year university examination questions for ${analysis.topic} in ${resolvedSubject}. These questions are extracted directly from official VTU examination sessions:`,
              key_terms: ["VTU Exam", "Previous Papers", analysis.topic],
            },
            ...qSections,
            {
              type: "conclusion",
              heading: "Exam Strategy & Focus Areas",
              text: `This topic appears frequently with standard weightage of 6 to 10 marks per question. Prepare formal definitions, labeled block diagrams, and comparison tables as per VTU evaluation rubrics.`,
              key_terms: ["Evaluation Rubric", "VTU Scheme"],
            },
          ],
        };

        return {
          answer: pyqAnswer,
          retrievedChunks: [],
          diagrams: [],
          pyqList: questionsToDisplay,
          previousYearQuestions: questionsToDisplay,
          modelPaperQuestions: pyqData.modelPaperQuestions,
          isImportantTopic: true,
          importanceSummary: `Tested in ${questionsToDisplay.length} past university exams.`,
          followUpQuiz: { topicId: null, questions: [] },
          groundingValidation: { valid: true, score: 1.0, unsupportedClaims: [] },
          provenance: questionsToDisplay.map(q => q.paper),
          retrievalConfidence: "HIGH",
          questionAnalysis: analysis,
        };
      }
    }

    // 1e. Specialized Model Paper Query Router (Master Prompt Sections 22 & 54)
    if (analysis.intent === "MODEL_PAPER") {
      const pyqData = retrievePYQs(resolvedSubject, question);
      const modelQuestions = pyqData.modelPaperQuestions.length > 0 ? pyqData.modelPaperQuestions : pyqData.pyqList.filter(q => q.isModelPaper);

      if (modelQuestions.length > 0) {
        const qSections = modelQuestions.map((p, idx) => ({
          type: "explanation" as const,
          heading: `${idx + 1}. Official VTU Model Question Paper (Module ${p.moduleNumber || analysis.module})`,
          text: p.question,
          key_terms: ["Model Paper", `${p.marks || 10}M`],
        }));

        const modelAnswer: StructuredAnswer = {
          question,
          subject_code: resolvedSubject,
          topic: `${analysis.topic} Model Questions`,
          module: analysis.module,
          marks: 10,
          co_reference: `CO${analysis.module}`,
          sections: [
            {
              type: "definition",
              heading: `Official VTU Model Question Papers — ${resolvedSubject} (${analysis.topic})`,
              text: `Below are official VTU Model Question Paper problems issued for ${analysis.topic} in ${resolvedSubject} under the 2022 Scheme:`,
              key_terms: ["VTU Model Paper", analysis.topic],
            },
            ...qSections,
          ],
        };

        return {
          answer: modelAnswer,
          retrievedChunks: [],
          diagrams: [],
          pyqList: modelQuestions,
          previousYearQuestions: pyqData.previousYearQuestions,
          modelPaperQuestions: modelQuestions,
          isImportantTopic: true,
          importanceSummary: `Found in official VTU Model Question Papers.`,
          followUpQuiz: { topicId: null, questions: [] },
          groundingValidation: { valid: true, score: 1.0, unsupportedClaims: [] },
          provenance: ["Official VTU Model Question Papers"],
          retrievalConfidence: "HIGH",
          questionAnalysis: analysis,
        };
      }
    }

    // 2. Code Question Pipeline (Task 19)
    if (analysis.requiresCode && isCodeQuestion(question)) {
      const codeResp = resolveCodePipeline(question);
      if (codeResp) {
        const codeAnswer: StructuredAnswer = {
          question,
          subject_code: resolvedSubject,
          topic: analysis.topic,
          module: analysis.module,
          marks: detectedMarks,
          co_reference: `CO${analysis.module}`,
          sections: [
            {
              type: "definition",
              heading: codeResp.programTitle,
              text: codeResp.explanation,
              key_terms: [codeResp.language, "Algorithm", "Implementation"],
            },
            {
              type: "how_it_works",
              heading: `Source Code (${codeResp.language.toUpperCase()})`,
              text: "```" + codeResp.language + "\n" + codeResp.sourceCode + "\n```",
              key_terms: ["Code", codeResp.language],
            },
            {
              type: "explanation",
              heading: "Complexity Analysis & Sample Execution",
              text: `Time Complexity: ${codeResp.timeComplexity}\nSpace Complexity: ${codeResp.spaceComplexity}\n\nSample Input/Output:\n${codeResp.sampleInputOutput}`,
              key_terms: ["Time Complexity", "Space Complexity"],
            },
          ],
        };

        return {
          answer: codeAnswer,
          retrievedChunks: [],
          diagrams: [],
          pyqList: [],
          previousYearQuestions: [],
          modelPaperQuestions: [],
          isImportantTopic: false,
          importanceSummary: "Programming solution retrieved.",
          followUpQuiz: { topicId: null, questions: [] },
          groundingValidation: { valid: true, score: 1.0, unsupportedClaims: [] },
          provenance: [`VTU Programming Notes (${codeResp.language.toUpperCase()})`],
          retrievalConfidence: "HIGH",
          questionAnalysis: analysis,
        };
      }
    }

    // 3. Deconstruct combined multi-part questions
    const deconstructed = deconstructStudentPrompt(question);

    // 4. Execute hybrid RAG pipeline (pgvector semantic + full-text + knowledge/ lexical)
    const tRetrieval0 = Date.now();
    const ragResult = await executeHybridRAG(resolvedSubject, question, moduleNumber);
    const effectiveSubject = ragResult.subjectCode || resolvedSubject;
    analysis.subject = effectiveSubject;
    const detectedModule = moduleNumber ?? ragResult.moduleNumber ?? analysis.module ?? 1;

    // 5. Candidate Reranking & Dynamic Context Allocation (Tasks 9, 10, 11, 12, 26)
    const rankedCandidates = rerankCandidates(ragResult.detailedChunks, analysis);

    // 5b. Concept Completeness Check & Targeted Re-Retrieval (Master Prompt Sections 24 & 25)
    const combinedCandidateText = rankedCandidates.slice(0, 5).map(c => c.content).join(" ");
    const completeness = evaluateConceptCompleteness(analysis.topic, combinedCandidateText);
    if (!completeness.isComplete && completeness.targetedSubtopicQueries.length > 0) {
      for (const subQuery of completeness.targetedSubtopicQueries) {
        const extraChunks = retrieveKnowledgeCandidates(effectiveSubject, subQuery, detectedModule);
        for (const ec of extraChunks) {
          if (!rankedCandidates.some(rc => rc.id === ec.id)) {
            rankedCandidates.push({
              ...ec,
              finalScore: (ec.rawScore || 10) * 1.15,
              contentType: "primary_module",
              provenance: {
                subject: effectiveSubject,
                module: ec.moduleNumber,
                sourceFile: ec.sourceFile,
                contentType: "primary_module",
                topic: ec.title,
              },
            });
          }
        }
      }
      rankedCandidates.sort((a, b) => b.finalScore - a.finalScore);
    }

    const dynamicRetrieval = allocateDynamicContext(rankedCandidates, analysis);

    // 6. Diagram Intelligence (Tasks 13–18)
    const diagramDecision = resolveDiagramDecision(
      effectiveSubject,
      question,
      analysis.topic,
      qType,
      detectedModule,
      analysis.keyPoints
    );

    // 7. Numerical & Formula Pipeline (Tasks 20 & 21)
    const formula = retrieveFormulaForQuery(question, effectiveSubject);

    // Observability Logging (Tasks 22 & 31)
    console.log(
      `[RAG /ask] Query: "${question.slice(0, 50)}" | Subject: ${effectiveSubject} | Module: ${detectedModule} | Type: ${qType} | Depth: ${analysis.estimatedDepth} | Confidence: ${dynamicRetrieval.retrievalConfidence} | Budget: ${dynamicRetrieval.allocatedBudget}c`
    );

    // Retrieval stage finished — surface real timings to streaming clients
    const retrievalMs = Date.now() - tRetrieval0;
    hooks.onPhase?.("retrieval_done", {
      subject: effectiveSubject,
      module: detectedModule,
      questionType: qType,
      confidence: dynamicRetrieval.retrievalConfidence,
      retrievalMs,
      chunks: ragResult.retrievedChunks,
      diagrams: ragResult.diagrams,
      pyqList: ragResult.pyqList,
      isImportantTopic: ragResult.isImportantTopic,
      importanceSummary: ragResult.importanceSummary,
    });

    // Fetch related topic from DB for BKT binding
    let topic = await prisma.topic.findFirst({
      where: { subjectCode: effectiveSubject, ...(moduleNumber ? { moduleNumber } : {}) },
      orderBy: { order: "asc" },
    });
    if (!topic) {
      topic = await prisma.topic.findFirst({
        where: { subjectCode: effectiveSubject },
        orderBy: { order: "asc" },
      });
    }
    if (!topic) {
      topic = await prisma.topic.findFirst({ orderBy: { id: "asc" } });
    }

    // 8. RAG Miss → Direct Gemini (keys 1..N) / OpenAI / Ollama fallback (never say "Not Found")
    const isModelFallback = !ragResult.hasContext && ragResult.retrievedChunks.length === 0;
    if (isModelFallback) {
      console.log(
        `[RAG /ask] No matching chunks for "${question.slice(0, 60)}" in ${effectiveSubject} — falling back to Ollama/API VTU model`
      );
      hooks.onPhase?.("retrieval_done", {
        subject: effectiveSubject,
        module: detectedModule,
        questionType: qType,
        confidence: "MODEL_FALLBACK",
        retrievalMs,
        chunks: [],
        diagrams: [],
        pyqList: [],
        isImportantTopic: false,
        importanceSummary: "No exact indexed chunk matched — answering via VTU AI model.",
      });
    }

    // 9. Build structured context-augmented user prompt (Tasks 11 & 14)
    let promptHeader = `[${effectiveSubject} Module ${detectedModule} — ${detectedMarks} Marks VTU Question — Type: ${qType.toUpperCase()}]`;
    if (deconstructed.isMultiPart) {
      promptHeader += `\nNote: The student asked a multi-part question with ${deconstructed.subQuestionsSummary.length} specific requirements:\n${deconstructed.subQuestionsSummary.map((s, idx) => `  ${idx + 1}. ${s}`).join("\n")}\nYou MUST explicitly answer all sub-parts!`;
    }
    if (analysis.requirements.length > 1) {
      promptHeader += `\n\n[MANDATORY QUESTION REQUIREMENTS]\nThe question contains ${analysis.requirements.length} mandatory requirements:\n${analysis.requirements.map((r, idx) => `  ${idx + 1}. ${r}`).join("\n")}\nAddress every requirement explicitly. Do not merge or silently omit any of them.`;
    }

    let contextSnippet = isModelFallback
      ? ""
      : dynamicRetrieval.contextString || ragResult.structuredContext || ragResult.textbookExcerpt;
    if (formula && analysis.requiresCalculation) {
      contextSnippet = `[VERIFIED VTU FORMULA: ${formula.formulaName}]\nFormula: ${formula.formulaPlainText}\nLaTeX: ${formula.formulaLatex}\nVariables:\n${formula.variables.map(v => `  - ${v.name}: ${v.description} (${v.unit || ""})`).join("\n")}\nWorked Solution Guide:\n${formula.sampleCalculation}\n\n${contextSnippet}`;
    }

    let userPromptWithRAG = `${promptHeader}\nQuestion: ${question}\n\n`;
    if (contextSnippet) {
      userPromptWithRAG += `Authoritative Syllabus Reference Context:\n${contextSnippet.slice(0, dynamicRetrieval.allocatedBudget)}\n\n`;
    } else if (isModelFallback) {
      userPromptWithRAG += `No exact passage was retrieved from local PDF chunks. Answer accurately using standard VTU 2022 Scheme / Computer Science textbook knowledge. Do not invent citations or past paper years.\n\n`;
    }
    if (!isModelFallback && ragResult.previousYearQuestions && ragResult.previousYearQuestions.length > 0) {
      userPromptWithRAG += `[PREVIOUS YEAR QUESTIONS (VERIFIED EXAMS)]\n${ragResult.previousYearQuestions.slice(0, 3).map(p => `• ${p.paper} (${p.marks}M): ${p.question}`).join("\n")}\n\n`;
    }
    if (!isModelFallback && ragResult.modelPaperQuestions && ragResult.modelPaperQuestions.length > 0) {
      userPromptWithRAG += `[MODEL PAPER QUESTIONS (PRACTICE ONLY)]\n${ragResult.modelPaperQuestions.slice(0, 2).map(m => `• ${m.paper} (${m.marks}M): ${m.question}`).join("\n")}\n\n`;
    }
    if (diagramDecision.requiresDiagram || diagramDecision.diagramHelpful) {
      if (diagramDecision.generatedDiagram) {
        userPromptWithRAG += `[DIAGRAM GUIDANCE]\nInclude the verified diagram: ${diagramDecision.generatedDiagram.title}\n\n`;
      }
    }
    userPromptWithRAG += isModelFallback
      ? `Provide a complete, accurate ${detectedMarks}-marks VTU-style answer. Return valid JSON matching the system schema.`
      : `Arrange and synthesize the retrieved RAG reference chunks above into a clear, accurate, well-structured ${detectedMarks}-marks VTU answer covering every part of the question. Preserve exact facts from the chunks, add brief clarifying explanations only where a sub-part needs it, and return valid JSON matching the system schema.`;

    // 7. Invoke Multi-Tier Resilient LLM with Controlled Retries (Tasks 15 & 16)
    let enrichedAnswer: StructuredAnswer | null = null;
    let lastValidation: GroundingValidationResult = {
      valid: false,
      groundingScore: 0,
      topicMatch: false,
      subjectMatch: false,
      unsupportedClaims: [],
      insufficientContext: false,
    };

    let retryCount = 0;
    // ponytail: 1 retry, parse-failure only. Grounding-score retries tripled
    // latency (3x90s at 12 tok/s) for marginal quality; score is flagged instead.
    const maxRetries = hooks.onToken ? 0 : 1;
    let currentPrompt = userPromptWithRAG;
    const activeSystemPrompt = isModelFallback ? FALLBACK_SYSTEM : SYSTEM;

    const tLlm0 = Date.now();
    while (retryCount <= maxRetries) {
      const messages = [
        { role: "system", content: activeSystemPrompt },
        { role: "user",   content: currentPrompt },
      ];

      const raw = await callLLM(messages, { onToken: hooks.onToken, signal: hooks.signal });

      const parsedByModel = parseJsonAnswer(raw);
      let parsed = parsedByModel;
      if (!parsed || typeof parsed !== "object") {
        // If RAG missed and the model returned plain prose, keep the model text instead of discarding it.
        const trimmedRaw = raw.trim();
        parsed = {
          question,
          subject_code: effectiveSubject,
          topic: deconstructed.cleanTopicName || topic?.name || question,
          module: detectedModule,
          marks: detectedMarks,
          co_reference: `CO${detectedModule}`,
          sections:
            isModelFallback && trimmedRaw.length > 40
              ? [
                  {
                    type: "explanation",
                    heading: `${deconstructed.cleanTopicName || question}`,
                    text: trimmedRaw,
                  },
                ]
              : [],
        };
      }

      // Baseline metadata
      parsed.question     = question;
      parsed.subject_code = effectiveSubject;
      parsed.module       = detectedModule;
      parsed.marks        = detectedMarks;
      const coMatch = String(parsed.co_reference || "").match(/\bCO[1-5]\b/i);
      parsed.co_reference = coMatch ? coMatch[0].toUpperCase() : `CO${detectedModule || 1}`;
      if (!parsed.topic) parsed.topic = deconstructed.cleanTopicName || topic?.name || question;

      const candidate = sanitizeAndEnrichAnswer(
        parsed as StructuredAnswer,
        effectiveSubject,
        question,
        contextSnippet,
        detectedMarks
      );

      // Replace known-unreliable model sections with textbook-verified content.
      candidate.sections = applyVerifiedSolutions(question, candidate.sections);

      // Unify diagram from diagramDecision for verified consistency
      applyDiagramDecision(candidate, diagramDecision);

      // Validate Grounding (Task 15)
      lastValidation = validateGrounding(
        candidate,
        contextSnippet,
        question,
        effectiveSubject,
        candidate.topic
      );

      console.log(
        `[RAG /ask] Attempt ${retryCount + 1}: Valid=${lastValidation.valid}, Score=${lastValidation.groundingScore}, Claims=${lastValidation.unsupportedClaims.length}, Reason=${lastValidation.reason || "OK"}`
      );

      // Requirement coverage is logged only — regenerating on it would add a
      // full 45-90s generation at demo-time hardware speed.
      const reqCoverage = validateRequirementCoverage(candidate, analysis.requirements);
      if (reqCoverage.missingRequirements.length > 0) {
        console.log(
          `[VTU /ask] RequirementCoverage=${reqCoverage.coverageRatio} MissingReq=${reqCoverage.missingRequirements.join(" | ")}`
        );
      }

      // Break when: LLM offline/empty, answer valid, streaming (no retry),
      // retry budget exhausted, or output was parseable (grounding score is
      // flagged, not retried — a full regeneration is too slow at 12 tok/s).
      const parseFailed = raw.trim().length > 0 && !parsedByModel;
      if (!raw || raw.trim().length === 0 || lastValidation.valid || hooks.onToken || retryCount === maxRetries || !parseFailed) {
        enrichedAnswer = candidate;
        break;
      }

      // Retry once with a correction prompt — only for invalid JSON output
      retryCount++;
      currentPrompt = `${userPromptWithRAG}\n\nCORRECTION: Your previous response was not valid JSON. Regenerate the answer as a single valid JSON object strictly adhering to the VTU syllabus context.`;
    }
    const llmMs = Date.now() - tLlm0;

      if (!enrichedAnswer) {
        enrichedAnswer = sanitizeAndEnrichAnswer(
          { question, subject_code: effectiveSubject, module: detectedModule, marks: detectedMarks, sections: [] } as any,
          effectiveSubject,
          question,
          contextSnippet,
          detectedMarks
        );
        applyDiagramDecision(enrichedAnswer, diagramDecision);
        enrichedAnswer.sections = applyVerifiedSolutions(question, enrichedAnswer.sections);
      }

    // 8. Follow-up Quiz — deterministic curated generator.
    // ponytail: dropped the second LLM call here; it added one more full
    // generation (~30-90s) to every answer. Revisit only if curated quality
    // measurably disappoints — then run it async AFTER the answer returns.
    const followUpQuiz: { topicId: string | null; questions: any[] } = {
      topicId: topic?.id ?? `${effectiveSubject}-m1-t1`,
      questions: generateCuratedTopicQuestions(
        enrichedAnswer.topic || deconstructed.cleanTopicName || question,
        effectiveSubject,
        question
      ),
    };

    const totalMs = Date.now() - t0;
    console.log(`[RAG /ask] timings: retrieval=${retrievalMs}ms llm=${llmMs}ms total=${totalMs}ms`);

    return {
      answer:                 enrichedAnswer,
      retrievedChunks:        ragResult.retrievedChunks,
      diagrams:               ragResult.diagrams,
      pyqList:                ragResult.pyqList,
      previousYearQuestions:  ragResult.previousYearQuestions,
      modelPaperQuestions:    ragResult.modelPaperQuestions,
      isImportantTopic:       ragResult.isImportantTopic,
      importanceSummary:      isModelFallback
        ? "Generated by VTU AI model (no exact indexed chunk matched — verify against official syllabus notes)."
        : ragResult.importanceSummary,
      followUpQuiz,
      groundingValidation: isModelFallback
        ? {
            valid: true,
            score: 0,
            unsupportedClaims: [],
            reason: "Model fallback used (Ollama/API) because no exact indexed chunk matched.",
          }
        : {
            valid: lastValidation.valid,
            score: lastValidation.groundingScore,
            unsupportedClaims: lastValidation.unsupportedClaims,
            reason: lastValidation.reason,
          },
      // Phase 4 enrichments
      provenance:             isModelFallback
        ? ["VTU AI Model Fallback (Ollama / API — no matching indexed chunk)"]
        : dynamicRetrieval.provenanceSummary,
      retrievalConfidence:    isModelFallback ? "MODEL_FALLBACK" : dynamicRetrieval.retrievalConfidence,
      diagramDecision,
      questionAnalysis:       analysis,
      formula:                formula ?? undefined,
      timings:                { retrievalMs, llmMs, totalMs },
    };
}

// ── POST /api/ai/ask — buffered JSON response ────────────────────────────────
router.post("/ask", requireAuth, aiLimiter, async (req: AuthRequest, res) => {
  try {
    const payload = await runAskPipeline(req.body as AskInput);
    res.json(payload);
  } catch (err: any) {
    const msg = String(err.message || err);
    res.status(500).json({ error: "AI request failed", detail: msg });
  }
});

// ── POST /api/ai/ask/stream — SSE: phase events, live tokens, final payload ──
router.post("/ask/stream", requireAuth, aiLimiter, async (req: AuthRequest, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Abort generation when the client disconnects (tab closed / Stop pressed).
  // res "close" fires on premature socket termination; req "close" alone is
  // unreliable once the request body has been fully consumed.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) {
      console.log("[RAG /ask/stream] client disconnected — aborting generation");
      controller.abort();
    }
  });

  try {
    const payload = await runAskPipeline(req.body as AskInput, {
      onToken: (t) => send("token", { t }),
      signal: controller.signal,
      onPhase: (phase, info) => send(phase, info),
    });
    send("done", payload);
  } catch (err: any) {
    if (controller.signal.aborted) {
      send("aborted", { error: "Client aborted" });
    } else {
      const msg = String(err.message || err);
      console.error("[RAG /ask/stream]", err);
      send("error", { error: "AI request failed", detail: msg });
    }
  } finally {
    res.end();
  }
});

// ── POST /api/ai/mcq-response — feed quiz answer into BKT ───────────────────
router.post("/mcq-response", requireAuth, aiLimiter, async (req: AuthRequest, res) => {
  try {
    const { topicId, correct } = z.object({
      topicId: z.string().nullable().optional(),
      correct: z.boolean(),
    }).parse(req.body);

    let targetTopicId = topicId;
    if (!targetTopicId) {
      const defaultTopic = await prisma.topic.findFirst({ orderBy: { id: "asc" } });
      targetTopicId = defaultTopic?.id ?? null;
    }

    if (!targetTopicId) {
      res.json({
        state: null,
        masteryBefore: 0.5,
        masteryAfter: correct ? 0.55 : 0.48,
        delta: correct ? 0.05 : -0.02,
        achievementsUnlocked: [],
      });
      return;
    }

    const topic = await prisma.topic.findUnique({ where: { id: targetTopicId } });
    if (!topic) {
      res.json({
        state: null,
        masteryBefore: 0.5,
        masteryAfter: correct ? 0.55 : 0.48,
        delta: correct ? 0.05 : -0.02,
        achievementsUnlocked: [],
      });
      return;
    }

    const state = await prisma.learningState.upsert({
      where:  { userId_topicId: { userId: req.user!.id, topicId: targetTopicId } },
      update: {},
      create: { userId: req.user!.id, topicId: targetTopicId },
    });

    const newMastery = bktUpdate(state.mastery, correct);
    await prisma.learningState.update({
      where: { id: state.id },
      data: {
        mastery:        newMastery,
        correctCount:   state.correctCount  + (correct ? 1 : 0),
        wrongCount:     state.wrongCount    + (correct ? 0 : 1),
        timesReviewed:  state.timesReviewed + 1,
        lastReviewedAt: new Date(),
      },
    });

    await prisma.studySession.create({
      data: { userId: req.user!.id, topicId: targetTopicId, method: "state-trace", correct },
    });

    res.json({
      state: {
        topicId: targetTopicId,
        mastery: newMastery,
        correctCount: state.correctCount + (correct ? 1 : 0),
        wrongCount: state.wrongCount + (correct ? 0 : 1),
      },
      masteryBefore: state.mastery,
      masteryAfter: newMastery,
      delta: newMastery - state.mastery,
      achievementsUnlocked: [],
    });
  } catch (err: any) {
    res.status(500).json({ error: "MCQ evaluation failed", detail: err.message });
  }
});

export default router;
