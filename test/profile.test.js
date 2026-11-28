process.env.NODE_ENV = "test";
const test = require("node:test");
const assert = require("node:assert/strict");
const { summarize, scoreFraud, createProfiler } = require("../src/profile");
const { createStore } = require("../src/state");
const { evaluateDeterministic } = require("../src/risk/deterministic");

const ME = "kaspatest:me";
const t = (min, inputs, outputs) => ({ txId: `t${min}`, time: Date.parse("2026-11-01T00:00:00Z") + min * 60_000, accepted: true, inputs, outputs });
const base = { txCount: 10, ageDays: 30, totalIn: 0, totalOut: 0, outgoingCount: 0, uniqueSenders: 1, uniqueRecipients: 1, uniqueCounterparties: 2, maxOutShare: 0, medianForwardMs: null, balanceKas: 10, reportedByKaspaGuard: false };

test("summarize: directions, change excluded, counterparties, forward delay", () => {
  const s = summarize(ME, [
    t(0, [{ address: "A", sompi: 100e8 }], [{ address: ME, sompi: 100e8 }]),
    t(3, [{ address: ME, sompi: 100e8 }], [{ address: "B", sompi: 95e8 }, { address: ME, sompi: 4.9e8 }]),
  ]);
  assert.deepEqual(s.rows.map((r) => [r.direction, r.amountKas]), [["in", 100], ["out", 95]]);
  assert.equal(s.uniqueSenders, 1);
  assert.equal(s.uniqueRecipients, 1);
  assert.equal(s.medianForwardMs, 3 * 60_000);
});

test("fraud score: drainer sweep is high", () => {
  const f = scoreFraud({ ...base, txCount: 6, ageDays: 0.5, totalIn: 500, totalOut: 495, outgoingCount: 3, medianForwardMs: 2 * 60_000, balanceKas: 0.1 });
  assert.ok(f.score >= 50, `got ${f.score}`);
  assert.ok(f.signals.some((s) => s.code === "SWEEP"));
});

test("fraud score: collect-and-forward fan-in", () => {
  const f = scoreFraud({ ...base, uniqueSenders: 25, uniqueRecipients: 1, maxOutShare: 1, totalIn: 1000, totalOut: 990, outgoingCount: 2, medianForwardMs: 5 * 60_000, balanceKas: 1 });
  assert.ok(f.signals.some((s) => s.code === "FAN_IN"));
  assert.ok(f.score >= 60, `got ${f.score}`);
});

test("fraud score: unknown, established and reported addresses", () => {
  const fresh = scoreFraud({ ...base, txCount: 0, ageDays: null, uniqueCounterparties: 0 });
  assert.equal(fresh.score, 30);
  assert.equal(fresh.confidence, "low");
  const est = scoreFraud({ ...base, txCount: 2000, ageDays: 500, uniqueCounterparties: 300, totalIn: 100, balanceKas: 90 });
  assert.ok(est.score <= 5, `got ${est.score}`);
  const rep = scoreFraud({ ...base, reportedByKaspaGuard: true });
  assert.ok(rep.score >= 80);
});

test("profiler: reported recipients are flagged; demo fixtures are labeled", async () => {
  const store = createStore();
  const tx = store.create({ fromAddress: "x", toAddress: "kaspatest:bad", amountKas: 1, rule: "" });
  tx.status = "PUBLISHED";
  const kaspa = { getRecipient: async () => ({ txCount: 3, balanceKas: 0, verified: true }), getHistory: async () => ({ ok: true, txs: [] }) };
  const p = createProfiler({ kaspa, store, useFixtures: true });
  const r = await p.profile("kaspatest:bad");
  assert.ok(r.fraud.signals.some((s) => s.code === "REPORTED"));
  const { DEMO } = require("../src/fixtures");
  const fx = await p.profile(DEMO.fresh);
  assert.equal(fx.source, "demo-fixture");
  assert.equal(fx.fraud.score, 30);
});

test("rules: recipient fraud estimate >= 70% holds the transfer for approval", () => {
  const cfg = { highThresholdKas: 20, criticalThresholdKas: 100, drainWarnRatio: 0.5, drainHighRatio: 0.75, drainCriticalRatio: 0.9, limitedHistoryTx: 5, defaultSplitRatio: 0.3 };
  const ctx = (score) => ({ sender: { balanceKas: 1000, verified: true }, recipient: { txCount: 50, isNewAddress: false, verified: true, fraud: { score, signals: [], trust: [] } } });
  assert.equal(evaluateDeterministic({ amountKas: 1, rule: "" }, ctx(20), cfg).decision, "ALLOW");
  const held = evaluateDeterministic({ amountKas: 1, rule: "" }, ctx(82), cfg);
  assert.equal(held.decision, "PENDING_2FA");
  assert.ok(held.factors.some((f) => f.code === "RECIPIENT_FRAUD_RISK"));
});
