process.env.NODE_ENV = "test";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStore, TransitionError } = require("../src/state");
const { createFirewall } = require("../src/firewall");
const { createKaspaClient } = require("../src/kaspa");
const { DEMO, SCENARIOS } = require("../src/fixtures");

const config = {
  risk: { highThresholdKas: 20, criticalThresholdKas: 100, drainWarnRatio: 0.5, drainHighRatio: 0.75, drainCriticalRatio: 0.9, limitedHistoryTx: 5, defaultSplitRatio: 0.3 },
  ai: { timeoutMs: 200 },
  zernio: { alertBannerUrl: "https://example.invalid/banner.png" },
};

function setup({ riskModel = null } = {}) {
  const store = createStore();
  const kaspa = createKaspaClient({ mainnetApi: "http://127.0.0.1:9", testnetApi: "http://127.0.0.1:9", timeoutMs: 50, useFixtures: true });
  const sent = [];
  const notifier = {
    name: "fake",
    live: true,
    sendOwnerAlert: async (tx) => (sent.push(["alert", tx.txId]), { sent: true, simulated: false, channel: "fake" }),
    sendOwnerConfirmation: async (_tx, text) => (sent.push(["confirm", text]), { sent: true, simulated: false }),
  };
  const posts = [];
  const social = {
    name: "fake-ig",
    live: true,
    publishFraudAlert: async (args) => (posts.push(args), { postId: `p${posts.length}`, url: `https://instagram.example/p/${posts.length}`, status: "published", mediaUrl: "m" }),
    getPostUrl: async () => ({ url: null }),
  };
  const firewall = createFirewall({ config, store, kaspa, riskModel, notifier, social });
  return { store, firewall, sent, posts };
}
const scenario = (id) => ({ vaultAddress: "", network: "testnet", ...SCENARIOS.find((s) => s.id === id).input });

test("state machine rejects invalid transitions", () => {
  const store = createStore();
  const tx = store.create({ fromAddress: DEMO.wallet, toAddress: DEMO.fresh, amountKas: 1, rule: "" });
  store.transition(tx, "ALLOWED");
  assert.throws(() => store.transition(tx, "AWAITING_OWNER"), TransitionError);
  assert.throws(() => store.transition(tx, "PUBLISHING"), TransitionError);
});

test("all demo scenarios produce their expected decision", async () => {
  const { firewall } = setup();
  for (const s of SCENARIOS) {
    const tx = await firewall.analyze(scenario(s.id));
    assert.equal(tx.decision, s.expected, s.id);
  }
});

test("critical transfer: BLOCKED, owner alerted, APPROVE refused, PUBLISH once (idempotent)", async () => {
  const { firewall, sent, posts } = setup();
  const tx = await firewall.analyze(scenario("critical"));
  assert.equal(tx.status, "BLOCKED");
  assert.equal(tx.ownerAlert.sent, true);
  assert.ok(sent.some(([k, id]) => k === "alert" && id === tx.txId));

  const approve = await firewall.handleOwnerCommand({ text: `APPROVE ${tx.txId}`, source: "test" });
  assert.equal(approve.ok, false);
  assert.equal(approve.code, "BLOCK_NOT_APPROVABLE");
  assert.equal(tx.status, "BLOCKED");

  const p1 = await firewall.handleOwnerCommand({ text: `PUBLISH ${tx.txId}`, source: "test" });
  assert.equal(p1.ok, true);
  assert.equal(tx.status, "PUBLISHED");
  assert.equal(tx.instagram.url, "https://instagram.example/p/1");
  const p2 = await firewall.handleOwnerCommand({ text: `PUBLISH ${tx.txId}`, source: "test" });
  assert.equal(p2.duplicate, true);
  assert.equal(posts.length, 1, "no duplicate Instagram post");
  assert.ok(!/definitely|scammer|scam\b/i.test(posts[0].caption), "caption avoids unsupported accusations");
});

test("pending transfer: APPROVE releases it; finalized tx can't go back", async () => {
  const { firewall } = setup();
  const tx = await firewall.analyze(scenario("medium"));
  assert.equal(tx.status, "AWAITING_OWNER");
  const r = await firewall.handleOwnerCommand({ text: "approve", source: "test" });
  assert.equal(r.ok, true);
  assert.equal(tx.status, "ALLOWED");
  const again = await firewall.handleOwnerCommand({ text: `FREEZE ${tx.txId}`, source: "test" });
  assert.equal(again.ok, false);
  assert.equal(tx.status, "ALLOWED");
});

test("bare APPROVE with several pending transactions asks for the id instead of guessing", async () => {
  const { firewall } = setup();
  const a = await firewall.analyze(scenario("medium"));
  const b = await firewall.analyze(scenario("medium"));
  const r = await firewall.handleOwnerCommand({ text: "APPROVE", source: "test" });
  assert.equal(r.code, "AMBIGUOUS_TX");
  assert.equal(a.status, "AWAITING_OWNER");
  assert.equal(b.status, "AWAITING_OWNER");
  const ok = await firewall.handleOwnerCommand({ text: `APPROVE ${b.txId}`, source: "test" });
  assert.equal(ok.ok, true);
  assert.equal(b.status, "ALLOWED");
  assert.equal(a.status, "AWAITING_OWNER");
});

test("unknown and conflicting commands are rejected", async () => {
  const { firewall } = setup();
  await firewall.analyze(scenario("medium"));
  assert.equal((await firewall.handleOwnerCommand({ text: "send all my KAS", source: "test" })).code, "UNKNOWN_COMMAND");
  assert.equal((await firewall.handleOwnerCommand({ text: "APPROVE FREEZE", source: "test" })).code, "AMBIGUOUS_COMMAND");
});

test("AI failure or timeout falls back to deterministic rules (no fake AI result)", async () => {
  const slow = { name: "slow-ai", analyze: () => new Promise((r) => setTimeout(() => r({ risk_score: 0, decision: "ALLOW", split_ratio: 0, reason: "late", factors: [] }), 1000)) };
  const { firewall } = setup({ riskModel: slow });
  const tx = await firewall.analyze(scenario("critical"));
  assert.equal(tx.engine, "rules-fallback");
  assert.equal(tx.aiRiskScore, null);
  assert.equal(tx.decision, "BLOCK");

  const broken = { name: "broken-ai", analyze: async () => { throw new Error("malformed JSON"); } };
  const tx2 = await setup({ riskModel: broken }).firewall.analyze(scenario("safe"));
  assert.equal(tx2.engine, "rules-fallback");
  assert.equal(tx2.decision, "ALLOW");
});

test("AI that says ALLOW cannot release a deterministic BLOCK", async () => {
  const lenient = { name: "lenient-ai", analyze: async () => ({ risk_score: 3, decision: "ALLOW", split_ratio: 0, reason: "Fine.", factors: [] }) };
  const tx = await setup({ riskModel: lenient }).firewall.analyze(scenario("critical"));
  assert.equal(tx.engine, "lenient-ai");
  assert.equal(tx.decision, "BLOCK");
  assert.equal(tx.aiRiskScore, 3);
  assert.ok(tx.deterministicRiskScore >= 90);
});
