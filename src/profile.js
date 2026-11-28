// Address profiling: on-chain account analysis + a heuristic fraud-likelihood estimate.
//
// The fraud % is an explainable ESTIMATE from on-chain behaviour, not proof. Every point comes
// from a named signal the dashboard shows; nothing is inferred by an AI here.
const SOMPI = 1e8;
const DAY = 86_400_000;
const { FIXTURES } = require("./fixtures");

/** Reduce raw transactions to this address's point of view. */
function summarize(address, txs) {
  const rows = txs
    .map((t) => {
      const inFromMe = t.inputs.filter((i) => i.address === address).reduce((s, i) => s + i.sompi, 0);
      const outToMe = t.outputs.filter((o) => o.address === address).reduce((s, o) => s + o.sompi, 0);
      const net = outToMe - inFromMe;
      const direction = inFromMe > 0 ? (net >= 0 ? "self" : "out") : "in";
      const counterparties =
        direction === "in"
          ? [...new Set(t.inputs.map((i) => i.address).filter((a) => a && a !== address))]
          : [...new Set(t.outputs.map((o) => o.address).filter((a) => a && a !== address))];
      // For outgoing: what actually left to others (excludes change back to self).
      const sentToOthers = direction === "out" ? t.outputs.filter((o) => o.address !== address).reduce((s, o) => s + o.sompi, 0) : 0;
      return { txId: t.txId, time: t.time, accepted: t.accepted, direction, amountKas: Math.abs(direction === "out" ? sentToOthers : net) / SOMPI, counterparties };
    })
    .sort((a, b) => (a.time || 0) - (b.time || 0));

  const incoming = rows.filter((r) => r.direction === "in");
  const outgoing = rows.filter((r) => r.direction === "out");
  const totalIn = incoming.reduce((s, r) => s + r.amountKas, 0);
  const totalOut = outgoing.reduce((s, r) => s + r.amountKas, 0);
  const senders = new Set(incoming.flatMap((r) => r.counterparties));
  const recipients = new Set(outgoing.flatMap((r) => r.counterparties));
  const outByRecipient = {};
  for (const r of outgoing) for (const c of r.counterparties) outByRecipient[c] = (outByRecipient[c] || 0) + r.amountKas / Math.max(1, r.counterparties.length);
  const maxOutShare = totalOut > 0 ? Math.max(...Object.values(outByRecipient)) / totalOut : 0;

  // How fast funds leave after arriving: delay from each outgoing tx back to the latest incoming tx.
  const delays = [];
  for (const o of outgoing) {
    const prevIn = [...incoming].reverse().find((i) => i.time && o.time && i.time <= o.time);
    if (prevIn) delays.push(o.time - prevIn.time);
  }
  delays.sort((a, b) => a - b);
  const medianForwardMs = delays.length ? delays[Math.floor(delays.length / 2)] : null;

  return {
    rows,
    totalIn,
    totalOut,
    uniqueSenders: senders.size,
    uniqueRecipients: recipients.size,
    uniqueCounterparties: new Set([...senders, ...recipients]).size,
    maxOutShare,
    medianForwardMs,
    firstSeen: rows[0]?.time ?? null,
    lastSeen: rows.at(-1)?.time ?? null,
  };
}

/**
 * Fraud likelihood from named signals.
 * risk:  p = 1 − Π(1 − w_i)   (independent indicators)
 * trust: p × Π(t_j)            (evidence of legitimate use)
 */
function scoreFraud(f) {
  const risk = [];
  const trust = [];
  const R = (code, w, text) => risk.push({ code, weight: w, text });
  const T = (code, m, text) => trust.push({ code, factor: m, text });

  if (f.reportedByKaspaGuard) R("REPORTED", 0.85, "Already reported as suspicious through KaspaGuard");
  if (f.txCount === 0) R("NO_HISTORY", 0.3, "No on-chain history: reputation unknown");
  else if (f.txCount !== null && f.txCount < 5) R("THIN_HISTORY", 0.12, `Only ${f.txCount} transaction${f.txCount === 1 ? "" : "s"} on record`);
  if (f.ageDays !== null && f.txCount > 0) {
    if (f.ageDays < 1) R("VERY_YOUNG", 0.2, "First seen less than a day ago");
    else if (f.ageDays < 7) R("YOUNG", 0.1, `First seen ${Math.floor(f.ageDays)} days ago`);
  }
  const sweeps = f.totalIn > 0 && f.totalOut / f.totalIn >= 0.9 && f.medianForwardMs !== null && f.medianForwardMs < 30 * 60_000 && f.outgoingCount >= 1;
  if (sweeps) R("SWEEP", 0.45, `Forwards ${Math.round((f.totalOut / f.totalIn) * 100)}% of what it receives, typically within ${Math.max(1, Math.round(f.medianForwardMs / 60_000))} min (drainer/mule pattern)`);
  if (f.uniqueSenders >= 10 && f.uniqueRecipients <= 2 && f.maxOutShare >= 0.8) R("FAN_IN", 0.3, `Collects from ${f.uniqueSenders} senders and forwards to ${f.uniqueRecipients}`);
  if (f.totalIn >= 100 && f.balanceKas !== null && f.balanceKas < f.totalIn * 0.01 && !sweeps) R("EMPTIED", 0.15, "Received funds were almost entirely moved out");

  if (f.ageDays !== null && f.ageDays >= 90 && f.uniqueCounterparties >= 20) T("ESTABLISHED", 0.5, `Active for ${Math.floor(f.ageDays)}+ days with ${f.uniqueCounterparties} counterparties`);
  if (f.txCount !== null && f.txCount >= 1000) T("HIGH_VOLUME", 0.6, `High-volume address (${f.txCount.toLocaleString("en-US")} transactions, service/exchange-like)`);
  if (f.txCount >= 5 && f.totalIn > 0 && f.balanceKas !== null && f.balanceKas >= f.totalIn * 0.5) T("HOLDS_FUNDS", 0.8, "Holds most of what it received");

  const pRisk = 1 - risk.reduce((p, s) => p * (1 - s.weight), 1);
  const pTrust = trust.reduce((p, s) => p * s.factor, 1);
  const score = Math.round(Math.min(99, Math.max(f.txCount === 0 ? 1 : 2, pRisk * pTrust * 100)));
  const level = score >= 75 ? "high" : score >= 50 ? "elevated" : score >= 20 ? "moderate" : "low";
  const confidence = f.lookupFailed ? "low" : f.txCount === 0 ? "low" : f.txCount >= 10 ? "high" : "medium";
  return { score, level, confidence, signals: risk, trust };
}

function createProfiler({ kaspa, store, useFixtures, cacheMs = 60_000, historyLimit = 100 }) {
  const cache = new Map();

  /** Was this address reported (community alert published) through KaspaGuard? */
  const reported = (address) => store.list().some((t) => t.toAddress === address && (t.status === "PUBLISHED" || t.instagramPrompt?.status === "APPROVED"));

  async function profile(address) {
    const hit = cache.get(address);
    if (hit && Date.now() - hit.at < cacheMs) return finalize(hit.data, address);

    const fx = useFixtures && FIXTURES[address];
    let data;
    if (fx) {
      // Demo fixture: synthesize a consistent profile (no live history exists for these addresses).
      const established = fx.txCount >= 100;
      data = {
        source: "demo-fixture",
        label: fx.label,
        balanceKas: fx.balanceKas,
        txCount: fx.txCount,
        analyzed: 0,
        ageDays: fx.txCount === 0 ? null : established ? 420 : 2,
        totalIn: established ? fx.balanceKas * 1.4 : fx.balanceKas,
        totalOut: established ? fx.balanceKas * 0.4 : 0,
        outgoingCount: established ? Math.round(fx.txCount / 2) : 0,
        uniqueSenders: established ? 180 : Math.min(fx.txCount, 1),
        uniqueRecipients: established ? 90 : 0,
        uniqueCounterparties: established ? 260 : Math.min(fx.txCount, 1),
        maxOutShare: 0,
        medianForwardMs: null,
        firstSeen: null,
        lastSeen: null,
        transactions: [],
        lookupFailed: false,
      };
    } else {
      const [sender, hist] = await Promise.all([kaspa.getRecipient(address), kaspa.getHistory(address, historyLimit)]);
      const s = summarize(address, hist.txs);
      const complete = sender.txCount !== null && hist.txs.length >= sender.txCount;
      data = {
        source: hist.ok && sender.verified ? "kaspa-api" : "partial",
        balanceKas: sender.balanceKas,
        txCount: sender.txCount ?? (hist.ok ? hist.txs.length : null),
        analyzed: hist.txs.length,
        // If we only saw part of the history, the true age is at least this old.
        ageDays: s.firstSeen ? (Date.now() - s.firstSeen) / DAY : null,
        ageIsLowerBound: !complete,
        totalIn: round(s.totalIn),
        totalOut: round(s.totalOut),
        outgoingCount: s.rows.filter((r) => r.direction === "out").length,
        uniqueSenders: s.uniqueSenders,
        uniqueRecipients: s.uniqueRecipients,
        uniqueCounterparties: s.uniqueCounterparties,
        maxOutShare: s.maxOutShare,
        medianForwardMs: s.medianForwardMs,
        firstSeen: s.firstSeen,
        lastSeen: s.lastSeen,
        transactions: s.rows.slice(-15).reverse(),
        lookupFailed: !hist.ok || !sender.verified,
      };
    }
    cache.set(address, { at: Date.now(), data });
    return finalize(data, address);
  }

  function finalize(data, address) {
    const fraud = scoreFraud({ ...data, reportedByKaspaGuard: reported(address) });
    return { address, network: address.startsWith("kaspatest:") ? "testnet" : "mainnet", ...data, fraud };
  }

  return { profile };
}

const round = (n) => Math.round(n * 1e8) / 1e8;

module.exports = { createProfiler, scoreFraud, summarize };
