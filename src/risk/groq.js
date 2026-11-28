// Minimal Groq client (OpenAI-compatible chat completions, JSON mode). No SDK needed.
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MODELS_URL = "https://api.groq.com/openai/v1/models";
const log = require("../log");

// Preferred JSON-capable chat models, best first. The configured GROQ_MODEL always wins if available.
const PREFERRED = ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "moonshotai/kimi-k2-instruct", "qwen/qwen3-32b", "openai/gpt-oss-20b", "meta-llama/llama-4-maverick-17b-128e-instruct", "meta-llama/llama-4-scout-17b-16e-instruct", "llama-3.1-8b-instant"];
const NOT_CHAT = /whisper|tts|guard|embed|playai|distil|compound|orpheus|safeguard|prompt-guard/i;
const resolved = new Map(); // apiKey hash -> Promise<model id>
let selectedModel = null; // last model actually in use (for /api/health and the dashboard)

/** Ask Groq which models this key can use and pick one (cached per key). */
function resolveModel(apiKey, configured) {
  const k = require("node:crypto").createHash("sha256").update(apiKey).digest("hex");
  if (!resolved.has(k)) {
    resolved.set(
      k,
      (async () => {
        const res = await fetch(MODELS_URL, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`Groq models HTTP ${res.status}`);
        const ids = ((await res.json())?.data ?? []).filter((m) => m.active !== false).map((m) => m.id).filter((id) => !NOT_CHAT.test(id));
        const pick = [configured, ...PREFERRED].find((id) => id && ids.includes(id)) || ids[0];
        if (!pick) throw new Error("no chat model available for this Groq key");
        log.info("groq.model.selected", { model: pick, configured, configuredAvailable: ids.includes(configured) });
        selectedModel = pick;
        return pick;
      })().catch((e) => {
        resolved.delete(k); // retry next time
        throw e;
      }),
    );
  }
  return resolved.get(k);
}

/**
 * Ask a Groq-hosted model for a JSON object. Throws on HTTP errors or non-JSON output;
 * callers validate the shape and fall back to deterministic logic on any failure.
 */
async function groqJson({ apiKey, model: configured, system, schema, input, timeoutMs = 8000, maxTokens = 400 }) {
  const model = await resolveModel(apiKey, configured);
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: maxTokens,
      ...(/gpt-oss/.test(model) ? { reasoning_effort: "low" } : {}),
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

module.exports = { groqJson, resolveModel, PREFERRED, getSelectedModel: () => selectedModel };
