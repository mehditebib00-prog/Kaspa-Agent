// Deterministic risk engine: pure function, no I/O, no AI. Sets the hard security floor.
const DECISIONS = ["ALLOW", "SPLIT", "PENDING_2FA", "BLOCK"];
const SEVERITY = { ALLOW: 0, SPLIT: 1, PENDING_2FA: 2, BLOCK: 3 };
const BANDS = { ALLOW: [0, 39], SPLIT: [0, 69], PENDING_2FA: [70, 89], BLOCK: [90, 100] };

const maxDecision = (a, b) => (SEVERITY[a] >= SEVERITY[b] ? a : b);
const clampToBand = (score, decision) => Math.min(BANDS[decision][1], Math.max(BANDS[decision][0], Math.round(score)));
const fmtKas = (n) => `${Number(n).toLocaleString("en-US", { maximumFractionDigits: 8 })} KAS`;
const pct = (r) => `${Math.round(r * 100)}%`;

/** Extract the owner's policy from plain language: a KAS limit, block intent and a savings percentage. */
function parsePolicy(rule) {
  const text = String(rule || "");
  let limitKas = null;
  let savingsPct = null;
  // Standalone numbers only: "2FA" or "tx_12345" must not read as limits.
  for (const m of text.matchAll(/(?<![\w.])(\d+(?:[.,]\d+)?)\s*(%|percent|kas)?(?![a-z0-9_])/gi)) {
    const n = Number(m[1].replace(",", "."));
    const unit = (m[2] || "").toLowerCase();
    if (unit === "%" || unit === "percent") savingsPct ??= n;
    else limitKas ??= n;
  }
  const wantsSavings = /\b(sav\w*|vault|tax|reserve|set aside)\b/i.test(text);
  return {
    limitKas,
    blockOverLimit: limitKas !== null && /\b(block|deny|reject|never|forbid|stop)\b/i.test(text),
    savingsRatio: savingsPct !== null && wantsSavings && savingsPct > 0 && savingsPct < 100 ? savingsPct / 100 : null,
  };
}

/**
 * @param {{amountKas:number, rule:string, vaultAddress?:string}} input
 * @param {{sender:{balanceKas:number|null, verified:boolean}, recipient:{txCount:number|null, isNewAddress:boolean, verified:boolean}}} ctx
 * @param {object} cfg  config.risk
 */
function evaluateDeterministic(input, ctx, cfg) {
  const { amountKas } = input;
  const policy = parsePolicy(input.rule);
  const highThreshold = policy.limitKas ?? cfg.highThresholdKas;
  const criticalThreshold = policy.blockOverLimit ? Math.min(policy.limitKas, cfg.criticalThresholdKas) : cfg.criticalThresholdKas;

  const factors = []; // { code, text, severity, points }
  const add = (code, text, severity, points) => factors.push({ code, text, severity, points });
  let floor = "ALLOW";
  const raise = (d) => (floor = maxDecision(floor, d));

  // Balance drain
  const balance = ctx.sender.balanceKas;
  const drainRatio = balance && balance > 0 ? amountKas / balance : null;
  if (balance === null) add("BALANCE_UNVERIFIED", "Sender balance could not be verified", "MEDIUM", 10);
  else if (amountKas > balance) {
    add("EXCEEDS_BALANCE", `Amount exceeds the wallet balance of ${fmtKas(balance)}`, "HIGH", 30);
    raise("PENDING_2FA");
  }
  if (drainRatio !== null && drainRatio > cfg.drainCriticalRatio) {
    add("DRAIN_CRITICAL", `Transfers ${pct(Math.min(drainRatio, 1))} of available balance`, "CRITICAL", 60);
    raise("BLOCK");
  } else if (drainRatio !== null && drainRatio > cfg.drainHighRatio) {
    add("DRAIN_HIGH", `Transfers ${pct(drainRatio)} of available balance`, "HIGH", 45);
    raise("PENDING_2FA");
  } else if (drainRatio !== null && drainRatio > cfg.drainWarnRatio) {
    add("DRAIN_WARN", `Transfers ${pct(drainRatio)} of available balance`, "HIGH", 30);
    raise("PENDING_2FA");
  }

  // Recipient history
  const r = ctx.recipient;
  const unknownRecipient = r.isNewAddress; // 0 tx or unverifiable
  if (!r.verified) add("RECIPIENT_UNVERIFIED", "Recipient history could not be verified", "MEDIUM", 15);
  else if (r.txCount === 0) add("NEW_RECIPIENT", "Recipient has no transaction history", "MEDIUM", 15);
  else if (r.txCount < cfg.limitedHistoryTx) add("LIMITED_HISTORY", `Recipient has limited history (${r.txCount} transaction${r.txCount === 1 ? "" : "s"})`, "LOW", 8);

  // Behavioural fraud estimate for the recipient (sweeping, fan-in, reported, …).
  const fraudThreshold = cfg.recipientFraudThreshold ?? 70;
  if (r.fraud && r.fraud.score >= fraudThreshold) {
    add("RECIPIENT_FRAUD_RISK", `Recipient shows fraud indicators (${r.fraud.score}% estimated)`, "HIGH", 25);
    raise("PENDING_2FA");
  }

  // Amount thresholds
  if (policy.blockOverLimit && amountKas > policy.limitKas) {
    add("OWNER_BLOCK_LIMIT", `Exceeds your ${fmtKas(policy.limitKas)} block limit`, "CRITICAL", 40);
    raise("BLOCK");
  } else if (amountKas >= criticalThreshold) {
    add("AMOUNT_CRITICAL", `Amount is at or above the ${fmtKas(criticalThreshold)} critical threshold`, "HIGH", 35);
    raise("PENDING_2FA");
  } else if (amountKas > highThreshold || (policy.limitKas === null && amountKas >= highThreshold)) {
    add(
      policy.limitKas !== null ? "OWNER_LIMIT" : "AMOUNT_HIGH",
      policy.limitKas !== null ? `Exceeds your ${fmtKas(policy.limitKas)} approval limit` : `Amount is at or above the ${fmtKas(highThreshold)} high-risk threshold`,
      "MEDIUM",
      25,
    );
    raise("PENDING_2FA");
  }

  // Combined drainer patterns
  if (unknownRecipient && drainRatio !== null && drainRatio > cfg.drainWarnRatio) {
    add("DRAINER_PATTERN", `${r.verified ? "New" : "Unverified"} recipient would receive ${pct(Math.min(drainRatio, 1))} of available balance`, "CRITICAL", 20);
    raise("BLOCK");
  } else if (unknownRecipient && amountKas >= criticalThreshold) {
    add("NEW_RECIPIENT_CRITICAL_AMOUNT", `${fmtKas(amountKas)} to a recipient with no verified history`, "CRITICAL", 20);
    raise("BLOCK");
  }

  let score = Math.min(100, 5 + factors.reduce((s, f) => s + f.points, 0));
  // Many medium signals without a hard rule still deserve owner review.
  if (score >= 70) raise("PENDING_2FA");

  // Owner savings policy
  let splitRatio = 0;
  if (floor === "ALLOW" && policy.savingsRatio) {
    floor = "SPLIT";
    splitRatio = policy.savingsRatio;
  } else if (floor === "ALLOW" && score >= 40) {
    // Medium risk: split into the vault if one exists, otherwise ask the owner.
    if (input.vaultAddress) {
      floor = "SPLIT";
      splitRatio = cfg.defaultSplitRatio;
    } else floor = "PENDING_2FA";
  }
  score = clampToBand(score, floor);

  const RANK = { CRITICAL: 3, HIGH: 2, MEDIUM: 1, LOW: 0 };
  const combined = factors.some((f) => f.code === "DRAINER_PATTERN" || f.code === "NEW_RECIPIENT_CRITICAL_AMOUNT");
  const SUBSUMED = new Set(["DRAIN_WARN", "DRAIN_HIGH", "NEW_RECIPIENT", "RECIPIENT_UNVERIFIED"]);
  const top = [...factors]
    .filter((f) => !(combined && SUBSUMED.has(f.code)))
    .sort((a, b) => RANK[b.severity] - RANK[a.severity] || b.points - a.points)
    .slice(0, 2).map((f) => f.text.charAt(0).toLowerCase() + f.text.slice(1));
  let reason;
  if (floor === "BLOCK") reason = `Held before broadcast: ${joinList(top)}.`;
  else if (floor === "PENDING_2FA") reason = `Owner approval required: ${joinList(top)}.`;
  else if (floor === "SPLIT" && policy.savingsRatio) reason = `Your savings rule routes ${pct(splitRatio)} of this payment to your vault.`;
  else if (floor === "SPLIT") reason = `Medium risk (${joinList(top)}); ${pct(splitRatio)} is routed to your vault.`;
  else if (factors.length) reason = `Within your policy; minor signals only: ${joinList(top)}.`;
  else reason = "Within your policy: no drain, history or threshold risk detected.";

  return {
    decision: floor,
    score,
    splitRatio,
    reason,
    factors,
    policy,
    metrics: { drainRatio, highThreshold, criticalThreshold },
  };
}

function joinList(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

module.exports = { evaluateDeterministic, parsePolicy, DECISIONS, SEVERITY, BANDS, maxDecision, clampToBand };
