import https from "https";

export interface ChatMessageInput {
  role: string;
  content: string;
}

const DEFAULT_GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite",
];

// Round-robin starting index so traffic balances cleanly across healthy keys
// while failing over immediately to the next key on error/429/503/timeout.
let nextKeyIndex = 0;

function getGeminiApiKeys(): string[] {
  const candidates: string[] = [];
  const listEnv = (process.env.GEMINI_API_KEYS || "").trim();
  if (listEnv) {
    for (const part of listEnv.split(",")) {
      const cleaned = part.trim();
      if (cleaned) candidates.push(cleaned);
    }
  }
  const singleKeys = [
    process.env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY_2,
    process.env.GEMINI_API_KEY_3,
    process.env.GEMINI_API_KEY_4,
    process.env.GEMINI_API_KEY_5,
  ];
  for (const raw of singleKeys) {
    const cleaned = (raw || "").trim();
    if (cleaned) candidates.push(cleaned);
  }
  // Deduplicate while preserving order
  return Array.from(new Set(candidates));
}

function callSingleGeminiModel(
  apiKey: string,
  keyLabel: string,
  model: string,
  payloadBody: string,
  timeoutMs: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "generativelanguage.googleapis.com",
        path: `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payloadBody),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            if (res.statusCode && res.statusCode >= 400) {
              const message = parsed?.error?.message || `HTTP ${res.statusCode}`;
              reject(new Error(`${keyLabel}/${model} (${res.statusCode}): ${message}`));
              return;
            }
            const parts: Array<{ text?: string }> =
              parsed?.candidates?.[0]?.content?.parts || [];
            const text = parts.map((p) => p.text || "").join("").trim();
            if (!text) {
              reject(new Error(`${keyLabel}/${model}: empty response`));
              return;
            }
            resolve(text);
          } catch {
            reject(new Error(`${keyLabel}/${model}: invalid JSON response`));
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`${keyLabel}/${model}: timeout`));
    });
    req.on("error", (err) => {
      // Never leak the key in network error messages
      const safeMsg = (err?.message || "network error").replace(/key=[^&\s]+/gi, "key=***");
      reject(new Error(`${keyLabel}/${model}: ${safeMsg}`));
    });
    req.write(payloadBody);
    req.end();
  });
}

/**
 * Calls Google Gemini generateContent API across all configured
 * GEMINI_API_KEY / GEMINI_API_KEY_2..5 env vars (never hardcoded) and fast
 * fallback models. Logs only redacted labels (key#1, key#2, ...).
 */
export async function geminiChat(
  messages: ChatMessageInput[],
  timeoutMs = 18_000
): Promise<string> {
  const keys = getGeminiApiKeys();
  if (keys.length === 0) {
    throw new Error("No Gemini API keys configured in environment");
  }

  const configured = (process.env.GEMINI_MODEL || "").trim();
  const models = configured
    ? [configured, ...DEFAULT_GEMINI_MODELS.filter((m) => m !== configured)]
    : DEFAULT_GEMINI_MODELS;

  const systemText = messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));

  if (contents.length === 0) {
    throw new Error("Gemini request requires at least one user message");
  }

  const payload: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: 0.25,
      maxOutputTokens: 2048,
      responseMimeType: "application/json",
    },
  };
  if (systemText) {
    payload.systemInstruction = { parts: [{ text: systemText }] };
  }
  const body = JSON.stringify(payload);

  const startIdx = nextKeyIndex % keys.length;
  nextKeyIndex = (startIdx + 1) % keys.length;

  let lastErr: Error = new Error("All Gemini API keys unavailable");
  // Outer loop tries primary model across all keys first (fastest failover),
  // then falls back to secondary models if every key hit a model-level issue.
  for (const model of models) {
    for (let offset = 0; offset < keys.length; offset++) {
      const idx = (startIdx + offset) % keys.length;
      const keyLabel = `key#${idx + 1}`;
      try {
        return await callSingleGeminiModel(keys[idx], keyLabel, model, body, timeoutMs);
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        console.warn(`[LLM] Gemini ${lastErr.message}`);
      }
    }
  }
  throw lastErr;
}
