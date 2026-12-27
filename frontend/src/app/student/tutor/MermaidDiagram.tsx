"use client";

import { useEffect, useState } from "react";
import { Copy, Check, Sparkles, PenTool, Layers, Code2 } from "lucide-react";

interface MermaidDiagramProps {
  code: string;
  title?: string;
  sketchGuide?: string;
}

const VALID_HEADER_RE =
  /^\s*(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|stateDiagram-v2|erDiagram|mindmap|pie|gantt|gitGraph)\b/i;

const EDGE_OPS_RE = /(\s+(?:-->|---|===|-\.->|<-->|==>)\s+)/;

function wrapBareEdgeSide(side: string): string {
  const trimmed = side.trim().replace(/;+$/, "");
  if (!trimmed || /^[\w-]+$/.test(trimmed)) return trimmed;
  if (
    trimmed.includes("[") ||
    trimmed.includes("(") ||
    trimmed.includes("{") ||
    trimmed.includes('"') ||
    trimmed.includes("|") ||
    trimmed.includes(":::")
  ) {
    return trimmed;
  }
  const id =
    "N" +
    trimmed
      .replace(/[^A-Za-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
  return `${id}["${trimmed.replace(/"/g, "'")}"]`;
}

/**
 * Repairs common LLM and template Mermaid syntax mistakes so diagrams compile
 * cleanly in Mermaid v12 instead of falling back to raw code text.
 */
export function sanitizeMermaid(code: string): string {
  let cleaned = (code || "")
    .replace(/\\n/g, "\n")
    .replace(/^```(?:mermaid)?\s*/gim, "")
    .replace(/^\s*```\s*$/gm, "")
    .trim();

  if (!cleaned) return "";

  if (!VALID_HEADER_RE.test(cleaned)) {
    cleaned = `flowchart TD\n${cleaned}`;
  }

  // Fix invalid combined shapes like M((["Label"])) -> M((("Label")))
  cleaned = cleaned
    .replace(/\(\(\["([^"]*)"\]\)\)/g, '((("$1")))')
    .replace(/\(\(\[([^\]]+)\]\)\)/g, '((("$1")))')
    // Fix nested double-bracket/brace shapes with << >> or [[ ]]
    .replace(/\[\["\[\[([^\]]+)\]\]\s*([^"]*)"\]\]/g, '[["$1 $2"]]')
    .replace(/\{\{"<<([^>]+)>>\s*([^"]*)"\}\}/g, '{{"$1 $2"}}')
    // Quote unquoted label content inside stadium/diamond/rect only when it has special braces
    .replace(/\{\s*"<([^>]+)>\s*([^"]*)"\s*\}/g, '{"$1 $2"}');

  // Collect defined classDef names and strip undefined :::class references
  const definedClasses = new Set<string>();
  for (const line of cleaned.split("\n")) {
    const match = line.trim().match(/^classDef\s+([A-Za-z0-9_-]+)/);
    if (match) definedClasses.add(match[1]);
  }
  cleaned = cleaned.replace(/:::([A-Za-z0-9_-]+)/g, (full, clsName) =>
    definedClasses.has(clsName) ? full : ""
  );

  // Only wrap bare multi-word labels in flowchart/graph mode
  if (/^\s*(flowchart|graph)\b/i.test(cleaned)) {
    cleaned = cleaned
      .split("\n")
      .map((line) => {
        const trimmed = line.trim();
        if (
          !trimmed ||
          trimmed.startsWith("classDef ") ||
          trimmed.startsWith("class ") ||
          trimmed.startsWith("style ") ||
          trimmed.startsWith("subgraph ") ||
          trimmed === "end"
        ) {
          return line;
        }
        if (EDGE_OPS_RE.test(line)) {
          return line
            .split(EDGE_OPS_RE)
            .map((part, idx) => (idx % 2 === 1 ? part : wrapBareEdgeSide(part)))
            .join("");
        }
        return line;
      })
      .join("\n");
  }

  return cleaned.trim();
}

/**
 * Fallback normalizer: strips styling directives and simplifies exotic node
 * delimiters so stubborn AI-generated Mermaid code still renders as SVG.
 */
function simplifyMermaid(code: string): string {
  const lines = sanitizeMermaid(code)
    .split("\n")
    .filter((line) => !/^\s*(classDef|class|style|linkStyle)\s+/i.test(line))
    .map((line) =>
      line
        .replace(/:::[A-Za-z0-9_-]+/g, "")
        .replace(/\(\(\("([^"]*)"\)\)\)/g, '["$1"]')
        .replace(/\(\["([^"]*)"\]\)/g, '["$1"]')
        .replace(/\[\["([^"]*)"\]\]/g, '["$1"]')
        .replace(/\{\{"([^"]*)"\}\}/g, '{"$1"}')
        .replace(/\[\/"([^"]*)"\/\]/g, '["$1"]')
        .replace(/===/g, "---")
    );
  return lines.join("\n").trim();
}

export default function MermaidDiagram({
  code,
  title,
  sketchGuide,
}: MermaidDiagramProps) {
  const [svgContent, setSvgContent] = useState<string>("");
  const [copied, setCopied] = useState(false);
  const [activeTab, setActiveTab] = useState<"visual" | "sketch" | "code">("visual");
  const [renderError, setRenderError] = useState(false);

  const sanitized = sanitizeMermaid(code);

  useEffect(() => {
    let isMounted = true;

    async function renderChart() {
      if (!sanitized) return;
      const mermaid = (await import("mermaid")).default;
      mermaid.initialize({
        startOnLoad: false,
        theme: "base",
        themeVariables: {
          primaryColor: "#e8720c",
          primaryTextColor: "#ffffff",
          primaryBorderColor: "#d66a0a",
          lineColor: "#e8720c",
          secondaryColor: "#3b82f6",
          tertiaryColor: "#10b981",
          fontFamily: "inherit",
          fontSize: "12px",
        },
        securityLevel: "loose",
      });

      const tryRender = async (source: string): Promise<string | null> => {
        const id = `mermaid-${Math.random().toString(36).substring(2, 9)}`;
        try {
          const { svg } = await mermaid.render(id, source);
          return svg;
        } catch {
          document.getElementById(`d${id}`)?.remove();
          return null;
        }
      };

      let svg = await tryRender(sanitized);
      if (!svg) {
        svg = await tryRender(simplifyMermaid(code));
      }

      if (isMounted) {
        if (svg) {
          setSvgContent(svg);
          setRenderError(false);
        } else {
          setRenderError(true);
        }
      }
    }

    renderChart();
    return () => {
      isMounted = false;
    };
  }, [code, sanitized]);

  const copyCode = () => {
    navigator.clipboard.writeText(sanitized || code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!code && !sketchGuide) return null;

  return (
    <div className="mt-5 rounded-xl border-2 border-amber-500/80 bg-amber-50/70 dark:bg-amber-950/40 p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3.5 pb-2.5 border-b border-amber-300 dark:border-amber-800">
        <div className="flex items-center gap-2.5">
          <div className="p-1.5 rounded-lg bg-amber-600 text-white shadow-xs">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <p className="text-[13px] font-black uppercase tracking-wider text-amber-950 dark:text-amber-100">
              {title || "AI-Synthesized Exam Architecture & Flow Diagram"}
            </p>
            <p className="text-[11px] text-[var(--text-secondary)]">
              Compiled SVG Diagram Tailored for VTU Answer Writing
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg bg-[var(--bg-tertiary)] p-0.5 border border-[var(--border-default)] text-[11px]">
            <button
              type="button"
              onClick={() => setActiveTab("visual")}
              className={`px-2.5 py-1 rounded-md font-bold transition flex items-center gap-1 ${
                activeTab === "visual"
                  ? "bg-[var(--accent-primary)] text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Layers className="h-3 w-3" /> Visual
            </button>
            {sketchGuide && (
              <button
                type="button"
                onClick={() => setActiveTab("sketch")}
                className={`px-2.5 py-1 rounded-md font-bold transition flex items-center gap-1 ${
                  activeTab === "sketch"
                    ? "bg-[var(--accent-primary)] text-white shadow-xs"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <PenTool className="h-3 w-3" /> Drawing Guide
              </button>
            )}
            <button
              type="button"
              onClick={() => setActiveTab("code")}
              className={`px-2.5 py-1 rounded-md font-bold transition flex items-center gap-1 ${
                activeTab === "code"
                  ? "bg-[var(--accent-primary)] text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Code2 className="h-3 w-3" /> Code
            </button>
          </div>

          <button
            type="button"
            onClick={copyCode}
            className="flex items-center gap-1 rounded-lg bg-[var(--bg-primary)] border border-[var(--border-default)] px-2.5 py-1 text-[11px] font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
            title="Copy Mermaid Diagram Code"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>

      {activeTab === "visual" && (
        <div className="relative rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-4 overflow-x-auto min-h-[140px] flex items-center justify-center shadow-inner">
          {!renderError && svgContent ? (
            <div
              className="w-full flex justify-center [&_svg]:max-w-full [&_svg]:h-auto"
              dangerouslySetInnerHTML={{ __html: svgContent }}
            />
          ) : (
            <pre className="text-xs font-mono text-[var(--text-primary)] p-3 bg-[var(--bg-secondary)] rounded-lg w-full overflow-x-auto whitespace-pre-wrap leading-relaxed border border-[var(--border-default)]">
              {sanitized || code}
            </pre>
          )}
        </div>
      )}

      {activeTab === "sketch" && sketchGuide && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-100/60 dark:bg-amber-950/60 p-4 text-[13px] leading-relaxed text-[var(--text-primary)]">
          <p className="font-black text-amber-950 dark:text-amber-200 mb-2 flex items-center gap-1.5">
            <PenTool className="h-4 w-4 text-amber-600 dark:text-amber-400" /> How to Sketch this in your VTU Answer Sheet (3-4 Marks Guaranteed):
          </p>
          <div className="whitespace-pre-wrap font-medium space-y-1">
            {sketchGuide}
          </div>
        </div>
      )}

      {activeTab === "code" && (
        <pre className="text-xs font-mono text-[var(--text-primary)] p-3 bg-[var(--bg-secondary)] rounded-lg w-full overflow-x-auto whitespace-pre-wrap leading-relaxed border border-[var(--border-default)]">
          {sanitized || code}
        </pre>
      )}
    </div>
  );
}
