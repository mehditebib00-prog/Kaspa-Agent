// Minimal Groq client (OpenAI-compatible chat completions, JSON mode). No SDK needed.
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

/**
 * Ask a Groq-hosted model for a JSON object. Throws on HTTP errors or non-JSON output;
 * callers validate the shape and fall back to deterministic logic on any failure.
 */
async function groqJson({ apiKey, model, system, schema, input, timeoutMs = 8000, maxTokens = 400 }) {
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: maxTokens,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: `${system}\n\nRespond with ONLY a JSON object that matches this JSON Schema:\n${JSON.stringify(schema)}` },
        { role: "user", content: JSON.stringify(input) },
      ],
    }),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new Error(`Groq HTTP ${res.status}${detail?.error?.message ? `: ${detail.error.message.slice(0, 120)}` : ""}`);
  }
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new Error("Groq returned no content");
  return JSON.parse(text);
}

module.exports = { groqJson };
