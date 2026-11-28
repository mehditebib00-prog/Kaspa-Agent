// HTTP-level tests. Zernio and AI keys are blanked so nothing external is ever called.
Object.assign(process.env, {
  NODE_ENV: "test",
  DEMO_MODE: "true",
  KASPA_MOCK: "true",
  ZERNIO_API_KEY: "",
  ZERNIO_INSTAGRAM_ACCOUNT_ID: "",
  ZERNIO_TELEGRAM_ACCOUNT_ID: "",
  ZERNIO_WHATSAPP_ACCOUNT_ID: "",
  ZERNIO_OWNER_PHONE: "",
  ZERNIO_WEBHOOK_SECRET: "test-secret",
  GEMINI_API_KEY: "",
  ANTHROPIC_API_KEY: "",
  GROQ_API_KEY: "",
  AI_PROVIDER: "rules",
  INBOX_POLL_MS: "0",
});
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { app } = require("../server");
const { SCENARIOS } = require("../src/fixtures");

let base;
let server;
test.before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

const post = (p, body, headers = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("analyze: contract fields, alias route, and validation", async () => {
  const r = await post("/api/analyze", SCENARIOS.find((s) => s.id === "critical").input);
  assert.equal(r.status, 200);
  const j = await r.json();
  for (const k of ["txId", "risk_score", "decision", "split_ratio", "whatsapp_sent", "instagram_url", "reason", "onChainContext", "status", "factors", "deterministic_risk_score"]) assert.ok(k in j, k);
  assert.equal(j.decision, "BLOCK");
  assert.equal(j.status, "BLOCKED");

  const alias = await post("/api/analyzeInput", SCENARIOS.find((s) => s.id === "safe").input);
  assert.equal((await alias.json()).decision, "ALLOW");

  const bad = await post("/api/analyze", { fromAddress: "kaspa:bad", toAddress: "x", amountKas: -5 });
  assert.equal(bad.status, 400);
  assert.ok((await bad.json()).details.length >= 2);

  assert.equal((await post("/api/analyze", "{not json")).status, 400);
  assert.equal((await post("/api/analyze", { rule: "x".repeat(20_000) })).status, 413);
});

test("tx-status returns live dashboard fields", async () => {
  const { txId } = await (await post("/api/analyze", SCENARIOS.find((s) => s.id === "medium").input)).json();
  const s = await (await fetch(`${base}/api/tx-status/${txId}`)).json();
  assert.equal(s.status, "AWAITING_OWNER");
  assert.equal(s.decision, "PENDING_2FA");
  assert.ok(Array.isArray(s.factors) && s.factors.length);
  assert.equal((await fetch(`${base}/api/tx-status/../etc`)).status, 404);
  assert.equal((await fetch(`${base}/api/tx-status/tx_abc`)).status, 400);
});

test("webhook: unsigned or forged Zernio events are rejected; signed ones accepted", async () => {
  const evt = JSON.stringify({ id: "evt_1", event: "message.received", message: { conversationId: "c1", direction: "incoming", text: "APPROVE", sender: { id: "999" } } });
  assert.equal((await post("/api/webhooks/zernio", evt)).status, 401);
  assert.equal((await post("/api/webhooks/zernio", evt, { "x-zernio-signature": "0".repeat(64) })).status, 401);
  const sig = crypto.createHmac("sha256", "test-secret").update(evt).digest("hex");
  assert.equal((await post("/api/webhooks/zernio", evt, { "x-zernio-signature": sig })).status, 200);
  const badShape = JSON.stringify({ id: "evt_2", event: "message.received" });
  const sig2 = crypto.createHmac("sha256", "test-secret").update(badShape).digest("hex");
  assert.equal((await post("/api/webhooks/zernio", badShape, { "x-zernio-signature": sig2 })).status, 400);
});

test("simulated replies: localhost only, bound to the right tx, publish is idempotent", async () => {
  const { txId } = await (await post("/api/analyze", SCENARIOS.find((s) => s.id === "critical").input)).json();
  const relayed = await post("/api/webhooks/zernio", { txId, reply: "PUBLISH" }, { "x-forwarded-for": "203.0.113.9" });
  assert.equal(relayed.status, 403);
  const p1 = await (await post("/api/webhooks/zernio", { txId, reply: "PUBLISH" })).json();
  assert.equal(p1.ok, true);
  assert.equal(p1.status, "PUBLISHED");
  assert.equal(p1.simulated, true);
  const p2 = await (await post("/api/webhooks/zernio", { txId, reply: "PUBLISH" })).json();
  assert.equal(p2.duplicate, true);
  assert.equal((await post("/api/webhooks/zernio", { txId: "tx_1", reply: "APPROVE" })).status, 400);
});

test("test-instagram: localhost only and structured error when not configured", async () => {
  assert.equal((await post("/api/test-instagram", {}, { "x-forwarded-for": "203.0.113.9" })).status, 403);
  const r = await post("/api/test-instagram", {});
  assert.equal(r.status, 400);
  assert.equal((await r.json()).code, "INSTAGRAM_NOT_CONFIGURED");
});

test("alert card renders locally as SVG and PNG", async () => {
  const { txId } = await (await post("/api/analyze", SCENARIOS.find((s) => s.id === "critical").input)).json();
  const svg = await fetch(`${base}/api/alert-card/${txId}.svg`);
  assert.match(await svg.text(), /KASPA GUARD/);
  const png = Buffer.from(await (await fetch(`${base}/api/alert-card/${txId}.png`)).arrayBuffer());
  assert.equal(png.subarray(1, 4).toString(), "PNG");
});

test("Telegram reply test input { txId, replyText }: localhost only, interprets yes/no", async () => {
  const { txId } = await (await post("/api/analyze", SCENARIOS.find((s) => s.id === "critical").input)).json();
  assert.equal((await post("/api/webhooks/zernio", { txId, replyText: "yes" }, { "x-forwarded-for": "203.0.113.9" })).status, 403);
  const no = await (await post("/api/webhooks/zernio", { txId, replyText: "no thanks" })).json();
  assert.equal(no.should_post, false);
  const s = await (await fetch(`${base}/api/tx-status/${txId}`)).json();
  assert.equal(s.instagram_decision, "DECLINED");
  assert.equal(s.instagram_url, null);

  const { txId: t2 } = await (await post("/api/analyze", SCENARIOS.find((s) => s.id === "critical").input)).json();
  const yes = await (await post("/api/webhooks/zernio", { txId: t2, replyText: "yes, note: reported twice" })).json();
  assert.equal(yes.should_post, true);
  assert.equal(yes.custom_note, "reported twice");
  const s2 = await (await fetch(`${base}/api/tx-status/${t2}`)).json();
  assert.equal(s2.instagram_decision, "APPROVED");
  assert.equal(s2.status, "PUBLISHED");
});
