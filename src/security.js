const crypto = require("node:crypto");
const log = require("./log");

/** Fixed-window in-memory rate limiter (per client + route). Enough for a single-node MVP. */
function rateLimit({ name, windowMs, max }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, windowMs).unref();
  return (req, res, next) => {
    const key = clientId(req);
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset <= now) hits.set(key, (h = { count: 0, reset: now + windowMs }));
    h.count++;
    res.setHeader("RateLimit-Limit", max);
    res.setHeader("RateLimit-Remaining", Math.max(0, max - h.count));
    if (h.count > max) {
      res.setHeader("Retry-After", Math.ceil((h.reset - now) / 1000));
      log.warn("ratelimit.exceeded", { route: name, client: key });
      return res.status(429).json({ error: "Too many requests", retryAfterSeconds: Math.ceil((h.reset - now) / 1000) });
    }
    next();
  };
}

/** Behind the tunnel every request arrives from 127.0.0.1, so prefer the forwarded client address. */
function clientId(req) {
  const fwd = String(req.get("x-forwarded-for") || "").split(",")[0].trim();
  return fwd || req.socket.remoteAddress || "unknown";
}

/** True only for requests made on this machine and not relayed through a tunnel/proxy. */
function isLocalRequest(req) {
  const relayed = req.get("x-forwarded-for") || req.get("x-real-ip") || req.get("cf-connecting-ip") || req.get("forwarded") || req.get("x-forwarded-host");
  const ip = req.socket.remoteAddress || "";
  return !relayed && (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1");
}

/** X-Zernio-Signature = hex HMAC-SHA256(raw body, secret). Constant-time compare. */
function verifyZernioSignature(rawBody, signature, secret) {
  if (!secret || !rawBody || typeof signature !== "string" || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(signature.toLowerCase(), "utf8"), Buffer.from(expected, "utf8"));
}

/** Minimal shape check for Zernio webhook payloads we act on. */
function validateZernioEvent(body) {
  if (!body || typeof body !== "object") return "body must be an object";
  if (typeof body.event !== "string" || body.event.length > 80) return "missing event";
  if (body.event === "message.received") {
    const m = body.message;
    if (!m || typeof m !== "object") return "missing message";
    if (typeof m.conversationId !== "string") return "missing message.conversationId";
    if (m.text != null && (typeof m.text !== "string" || m.text.length > 2000)) return "invalid message.text";
  }
  return null;
}

module.exports = { rateLimit, clientId, isLocalRequest, verifyZernioSignature, validateZernioEvent };
