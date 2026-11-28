// Final decision engine: combines deterministic risk + AI risk + owner policy.
// Invariants:
//   1. The final decision is never less severe than the deterministic floor.
//   2. The AI can escalate to PENDING_2FA (owner review) but cannot produce BLOCK on its own;
//      BLOCK requires a deterministic critical finding.
//   3. AI can propose a SPLIT only when the owner has a vault.
const { SEVERITY, maxDecision, clampToBand } = require("./deterministic");
const log = require("../log");

function finalizeDecision({ det, ai, input }) {
  let decision = det.decision;
  let basis = det.decision === "ALLOW" ? "within_policy" : `deterministic_${det.decision.toLowerCase()}`;
  let splitRatio = det.splitRatio;

  if (ai) {
    let aiDecision = ai.decision;
    if (aiDecision === "BLOCK" && det.decision !== "BLOCK") aiDecision = "PENDING_2FA"; // AI-only BLOCK → owner decides
    if (aiDecision === "SPLIT" && !input.vaultAddress) aiDecision = "PENDING_2FA";
    if (SEVERITY[aiDecision] > SEVERITY[decision]) {
      decision = maxDecision(decision, aiDecision);
      basis = ai.decision === "BLOCK" ? "ai_block_downgraded_to_owner_review" : `ai_escalated_${decision.toLowerCase()}`;
      if (decision === "SPLIT") splitRatio = Math.min(0.5, Math.max(0.05, ai.split_ratio || 0.3));
    }
  }
  if (decision !== "SPLIT") splitRatio = 0;

  const combined = ai ? 0.6 * det.score + 0.4 * ai.risk_score : det.score;
  const riskScore = clampToBand(Math.max(combined, decision === det.decision ? det.score : combined), decision);

  // Reason: deterministic explanation first (facts), AI context second (if it adds anything).
  let reason = det.reason;
  if (ai && decision !== det.decision) reason = `${ai.reason} ${det.decision === "ALLOW" ? "" : det.reason}`.trim();
  else if (ai && ai.reason && decision !== "ALLOW") reason = `${det.reason} AI: ${ai.reason}`;
  reason = reason.slice(0, 420);

  const factors = dedupe([...det.factors.sort((a, b) => b.points - a.points).map((f) => f.text), ...(ai ? ai.factors.map((f) => `AI: ${f}`) : [])]).slice(0, 6);

  log.info("decision.finalized", {
    decision,
    basis,
    risk_score: riskScore,
    deterministic: { decision: det.decision, score: det.score },
    ai: ai ? { decision: ai.decision, score: ai.risk_score } : null,
  });

  return {
    decision,
    riskScore,
    splitRatio: Math.round(splitRatio * 100) / 100,
    reason,
    factors,
    basis,
    deterministicRiskScore: det.score,
    aiRiskScore: ai ? ai.risk_score : null,
  };
}

const dedupe = (arr) => [...new Set(arr)];

module.exports = { finalizeDecision };
