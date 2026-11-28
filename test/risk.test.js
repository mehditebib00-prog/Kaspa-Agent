process.env.NODE_ENV = "test";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseKaspaAddress } = require("../src/kaspa-address");
const { validateAnalyzeInput } = require("../src/validation");
const { evaluateDeterministic, parsePolicy } = require("../src/risk/deterministic");
const { finalizeDecision } = require("../src/risk/decision");
const { validateResult } = require("../src/risk/models");
const { DEMO } = require("../src/fixtures");

const RISK = { highThresholdKas: 20, criticalThresholdKas: 100, drainWarnRatio: 0.5, drainHighRatio: 0.75, drainCriticalRatio: 0.9, limitedHistoryTx: 5, defaultSplitRatio: 0.3 };
const LIMITS = { maxAmountKas: 28_700_000_000, maxRuleLength: 500 };
const ctx = (balanceKas, txCount, verified = true) => ({
  sender: { balanceKas, verified: balanceKas !== null },
  recipient: { txCount, isNewAddress: txCount === null || txCount === 0, verified },
});

test("address validation: checksum, prefix, charset", () => {
  assert.equal(parseKaspaAddress("kaspa:qr54v0692g4csc45z6phshyh2twy5dv73mylx5uqjtpphynvg70vksky9xffw").valid, true);
  assert.equal(parseKaspaAddress("kaspa:precqv0krj3r6uyyfa36ga7s0u9jct0v4wg8ctsfde2gkrsgwgw8jgxfzfc98").valid, true);
  assert.equal(parseKaspaAddress("kaspa:qr54v0692g4csc45z6phshyh2twy5dv73mylx5uqjtpphynvg70vksky9xffx").error, "checksum mismatch");
  assert.equal(parseKaspaAddress("bitcoin:qr54v0692g4csc45z6phshyh2twy5dv73mylx5uqjtpphynvg70vksky9xffw").valid, false);
  assert.equal(parseKaspaAddress("kaspa:QR54").valid, false);
  assert.equal(parseKaspaAddress(DEMO.fresh).valid, true);
});

test("input validation rejects bad amounts, addresses and payloads", () => {
  const base = { fromAddress: DEMO.wallet, toAddress: DEMO.merchant, amountKas: 10, rule: "" };
  assert.equal(validateAnalyzeInput(base, LIMITS).ok, true);
  for (const amountKas of [NaN, Infinity, -1, 0, "abc", "1e9", 1e12, 0.123456789, null]) {
    assert.equal(validateAnalyzeInput({ ...base, amountKas }, LIMITS).ok, false, `amount ${amountKas}`);
  }
  assert.equal(validateAnalyzeInput({ ...base, amountKas: "12.5" }, LIMITS).value.amountKas, 12.5);
  assert.equal(validateAnalyzeInput({ ...base, toAddress: "kaspa:nope" }, LIMITS).ok, false);
  assert.equal(validateAnalyzeInput({ ...base, toAddress: "kaspa:qr54v0692g4csc45z6phshyh2twy5dv73mylx5uqjtpphynvg70vksky9xffw" }, LIMITS).ok, false, "network mismatch");
  assert.equal(validateAnalyzeInput({ ...base, rule: "x".repeat(501) }, LIMITS).ok, false);
  assert.equal(validateAnalyzeInput({ ...base, toAddress: base.fromAddress }, LIMITS).ok, false);
  assert.equal(validateAnalyzeInput([], LIMITS).ok, false);
});

test("policy parsing ignores 2FA / tx ids and finds limits and savings", () => {
  assert.deepEqual(parsePolicy("Require 2FA over 50 KAS"), { limitKas: 50, blockOverLimit: false, savingsRatio: null });
  assert.equal(parsePolicy("Block anything over 100 KAS").blockOverLimit, true);
  assert.equal(parsePolicy("Save 20% of every payment to my vault").savingsRatio, 0.2);
});

test("demo scenarios: SAFE → ALLOW, MEDIUM → PENDING_2FA, CRITICAL → BLOCK, SAVINGS → SPLIT", () => {
  assert.equal(evaluateDeterministic({ amountKas: 10, rule: "" }, ctx(125, 842), RISK).decision, "ALLOW");
  assert.equal(evaluateDeterministic({ amountKas: 25, rule: "" }, ctx(125, 3), RISK).decision, "PENDING_2FA");
  const crit = evaluateDeterministic({ amountKas: 85, rule: "" }, ctx(125, 0), RISK);
  assert.equal(crit.decision, "BLOCK");
  assert.ok(crit.score >= 90);
  assert.ok(crit.factors.some((f) => f.code === "DRAINER_PATTERN"));
  const split = evaluateDeterministic({ amountKas: 15, rule: "Save 20% to my vault", vaultAddress: DEMO.vault }, ctx(125, 842), RISK);
  assert.equal(split.decision, "SPLIT");
  assert.equal(split.splitRatio, 0.2);
});

test("drain severity tiers and unverifiable data are conservative", () => {
  assert.equal(evaluateDeterministic({ amountKas: 95, rule: "" }, ctx(100, 900), RISK).decision, "BLOCK"); // >90%
  assert.equal(evaluateDeterministic({ amountKas: 15, rule: "" }, ctx(25, 900), RISK).decision, "PENDING_2FA"); // 60%
  const unknown = evaluateDeterministic({ amountKas: 25, rule: "" }, { sender: { balanceKas: null, verified: false }, recipient: { txCount: null, isNewAddress: true, verified: false } }, RISK);
  assert.equal(unknown.decision, "PENDING_2FA");
  assert.ok(unknown.factors.some((f) => f.code === "RECIPIENT_UNVERIFIED"));
});

test("final decision: AI can never override a deterministic BLOCK", () => {
  const det = evaluateDeterministic({ amountKas: 85, rule: "" }, ctx(125, 0), RISK);
  const ai = { risk_score: 5, decision: "ALLOW", split_ratio: 0, reason: "Looks fine.", factors: [] };
  const f = finalizeDecision({ det, ai, input: {} });
  assert.equal(f.decision, "BLOCK");
  assert.ok(f.riskScore >= 90);
  assert.equal(f.aiRiskScore, 5);
});

test("final decision: AI-only BLOCK becomes owner review; AI can escalate but not lower", () => {
  const safe = evaluateDeterministic({ amountKas: 10, rule: "" }, ctx(125, 842), RISK);
  const aiBlock = finalizeDecision({ det: safe, ai: { risk_score: 97, decision: "BLOCK", split_ratio: 0, reason: "Suspicious.", factors: [] }, input: {} });
  assert.equal(aiBlock.decision, "PENDING_2FA");
  assert.equal(aiBlock.basis, "ai_block_downgraded_to_owner_review");
  const medium = evaluateDeterministic({ amountKas: 25, rule: "" }, ctx(125, 3), RISK);
  const aiAllow = finalizeDecision({ det: medium, ai: { risk_score: 10, decision: "ALLOW", split_ratio: 0, reason: "ok", factors: [] }, input: {} });
  assert.equal(aiAllow.decision, "PENDING_2FA");
  assert.ok(aiAllow.riskScore >= 70);
});

test("AI output validation rejects malformed results instead of patching them", () => {
  assert.throws(() => validateResult({ risk_score: 120, decision: "ALLOW", split_ratio: 0, reason: "x", factors: [] }));
  assert.throws(() => validateResult({ risk_score: 50, decision: "MAYBE", split_ratio: 0, reason: "x", factors: [] }));
  assert.throws(() => validateResult({ risk_score: 50.5, decision: "ALLOW", split_ratio: 0, reason: "x", factors: [] }));
  assert.throws(() => validateResult({ risk_score: 50, decision: "ALLOW", split_ratio: 0, reason: "", factors: [] }));
  assert.equal(validateResult({ risk_score: 50, decision: "SPLIT", split_ratio: 0.3, reason: "x", factors: ["a"] }).split_ratio, 0.3);
});
