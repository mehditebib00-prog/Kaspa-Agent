// Structured JSON-line logging. Secrets are redacted by key name and by value pattern.
const SECRET_KEY = /(api[_-]?key|secret|token|private|password|authorization|signature)/i;
const SECRET_VALUE = /\b(sk_[a-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g;

function redact(value, depth = 0) {
  if (depth > 4) return "[depth]";
  if (typeof value === "string") return value.replace(SECRET_VALUE, "[redacted]");
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1);
    return out;
  }
  return value;
}

function write(level, event, fields) {
  if (process.env.NODE_ENV === "test" && !process.env.KG_LOG) return;
  const line = { t: new Date().toISOString(), level, event, ...redact(fields || {}) };
  (level === "error" ? console.error : console.log)(JSON.stringify(line));
}

module.exports = {
  info: (event, fields) => write("info", event, fields),
  warn: (event, fields) => write("warn", event, fields),
  error: (event, fields) => write("error", event, fields),
  redact,
};
