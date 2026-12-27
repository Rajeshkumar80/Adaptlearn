import https from "https";

export interface OpenAIChatMessage {
  role: string;
  content: string;
}

const DEFAULT_OPENAI_MODEL = "gpt-4o-mini";

/**
 * Calls the OpenAI Chat Completions API using OPENAI_API_KEY from env.
 * Requests structured JSON output matching the AdaptLearn tutor schema.
 */
export function openaiChat(
  messages: OpenAIChatMessage[],
  timeoutMs = 25_000
): Promise<string> {
  return new Promise((resolve, reject) => {
    const apiKey = (process.env.OPENAI_API_KEY || "").trim();
    if (!apiKey) {
      reject(new Error("No OPENAI_API_KEY configured"));
      return;
    }

    const model = (process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL).trim();
    const formatted = messages.map((m) => ({
      role: m.role === "assistant" ? "assistant" : m.role === "system" ? "system" : "user",
      content: m.content,
    }));

    const body = JSON.stringify({
      model,
      messages: formatted,
      temperature: 0.25,
      max_tokens: 2048,
      response_format: { type: "json_object" },
    });

    const req = https.request(
      {
        hostname: "api.openai.com",
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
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
              reject(new Error(`OpenAI API error (${res.statusCode}): ${message}`));
              return;
            }
            const text = String(parsed?.choices?.[0]?.message?.content || "").trim();
            if (!text) {
              reject(new Error("OpenAI returned empty content"));
              return;
            }
            resolve(text);
          } catch {
            reject(new Error("Failed to parse OpenAI API response"));
          }
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error("OpenAI API timeout"));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}
