// In-memory transaction store with an explicit, enforced state machine.
const crypto = require("node:crypto");

/** @typedef {"ANALYZING"|"ALLOWED"|"AWAITING_OWNER"|"BLOCKED"|"FROZEN"|"PUBLISHING"|"PUBLISHED"|"PUBLISH_FAILED"|"FAILED"} Status */
const TRANSITIONS = {
  ANALYZING: ["ALLOWED", "AWAITING_OWNER", "BLOCKED", "FAILED"],
  AWAITING_OWNER: ["ALLOWED", "FROZEN"], // APPROVE / FREEZE (PUBLISH freezes first)
  BLOCKED: ["PUBLISHING"],
  FROZEN: ["PUBLISHING"],
  PUBLISHING: ["PUBLISHED", "PUBLISH_FAILED"],
  PUBLISH_FAILED: ["PUBLISHING"], // retry
  ALLOWED: ["BROADCAST"], // signed & broadcast by the owner's wallet (Kasware)
  BROADCAST: [],
  PUBLISHED: [],
  FAILED: [],
};
const FINAL = new Set(["BROADCAST", "PUBLISHED", "FAILED"]);

class TransitionError extends Error {
  constructor(from, to) {
    super(`Invalid transition ${from} → ${to}`);
    this.from = from;
    this.to = to;
  }
}

/** Status the analysis settles into for each decision. */
const STATUS_FOR_DECISION = { ALLOW: "ALLOWED", SPLIT: "ALLOWED", PENDING_2FA: "AWAITING_OWNER", BLOCK: "BLOCKED" };

function createStore() {
  /** @type {Map<string, object>} */
  const txs = new Map();
  const processedEventIds = new Set();

  function newTxId() {
    let id;
    do id = `tx_${crypto.randomInt(10000, 100000)}`;
    while (txs.has(id));
    return id;
  }

  /** Creates a TransactionState in ANALYZING. */
  function create(input) {
    const now = new Date().toISOString();
    const tx = {
      txId: newTxId(),
      fromAddress: input.fromAddress,
      toAddress: input.toAddress,
      amountKas: input.amountKas,
      rule: input.rule,
      vaultAddress: input.vaultAddress || undefined,
      network: input.network,
      riskScore: null,
      aiRiskScore: null,
      deterministicRiskScore: null,
      decision: null,
      originalDecision: null,
      decisionBasis: null,
      status: "ANALYZING",
      reason: "",
      factors: [],
      splitRatio: 0,
      split: null,
      engine: null,
      aiError: null,
      ai: null, // advisory AI output: { model, decision, riskScore, reason, factors }
      onChainContext: null,
      ownerAlert: { sent: false, simulated: false, channel: null, error: null },
      instagram: { postId: null, url: null, status: null, error: null, simulated: false, mediaUrl: null },
      messages: [], // owner conversation transcript for this transaction (outbound + inbound)
      instagramPrompt: null, // Telegram "post on Instagram?" decision: ASKED | APPROVED | DECLINED
      onChain: null, // after the wallet broadcasts: { txIds, verification, checks, explorerUrls }
      recipientProfile: null, // on-chain analysis + fraud estimate of the recipient
      history: [{ at: now, event: "CREATED" }],
      processedWebhookIds: [],
      createdAt: now,
      updatedAt: now,
    };
    txs.set(tx.txId, tx);
    return tx;
  }

  function transition(tx, to, event, patch = {}) {
    if (!TRANSITIONS[tx.status]?.includes(to)) throw new TransitionError(tx.status, to);
    Object.assign(tx, patch, { status: to });
    touch(tx, event || `STATUS_${to}`);
    return tx;
  }

  function touch(tx, event, patch) {
    if (patch) Object.assign(tx, patch);
    tx.updatedAt = new Date().toISOString();
    if (event) tx.history.push({ at: tx.updatedAt, event });
  }

  const get = (id) => txs.get(id) ?? null;
  const list = () => [...txs.values()].reverse();
  const canTransition = (tx, to) => Boolean(TRANSITIONS[tx.status]?.includes(to));

  /** Dedupe webhook deliveries (Zernio retries). Returns false if already seen. */
  function markEvent(id) {
    if (!id) return true;
    if (processedEventIds.has(id)) return false;
    processedEventIds.add(id);
    if (processedEventIds.size > 5000) processedEventIds.delete(processedEventIds.values().next().value);
    return true;
  }

  return { create, transition, touch, get, list, canTransition, markEvent, txs };
}

module.exports = { createStore, TRANSITIONS, FINAL, STATUS_FOR_DECISION, TransitionError };
