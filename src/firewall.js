// KaspaGuard core: pre-transaction firewall orchestration.
// inspect → analyze → decide → notify → (owner) approve / freeze / publish
const log = require("./log");
const { evaluateDeterministic } = require("./risk/deterministic");
const { finalizeDecision } = require("./risk/decision");
const { STATUS_FOR_DECISION } = require("./state");
const { renderCardPng, fraudCaption } = require("./card");
const { ownerAlertText, zernioError } = require("./providers/zernio");

const COMMANDS = ["APPROVE", "FREEZE", "PUBLISH"];
/** The deterministic part of the reason: factual, safe for public posts. */
const publicReason = (tx) => String(tx.reason || "").split(" AI: ")[0];
/** Potential fraud: risk ≥ 70 or a PENDING_2FA / BLOCK verdict. */
const isFlagged = (tx) => tx.riskScore >= 70 || tx.originalDecision === "PENDING_2FA" || tx.originalDecision === "BLOCK";
const round8 = (n) => Math.round(n * 1e8) / 1e8;
const withTimeout = (p, ms, msg) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => (t = setTimeout(() => rej(new Error(msg)), ms)))]).finally(() => clearTimeout(t));
};

// hooks: { onFlagged(tx), onInstagramUrl(tx, url), groupLive } — set by the Telegram fraud desk.
function createFirewall({ config, store, kaspa, riskModel, notifier, social, hooks = {}, profiler = null }) {
  // ── Analysis ──────────────────────────────────────────────────────────────
  async function analyze(input) {
    const tx = store.create(input);
    try {
      const [sender, recipient, recipientProfile] = await Promise.all([
        kaspa.getSender(input.fromAddress),
        kaspa.getRecipient(input.toAddress),
        profiler ? profiler.profile(input.toAddress).catch(() => null) : null,
      ]);
      if (recipientProfile) recipient.fraud = recipientProfile.fraud;
      tx.recipientProfile = recipientProfile ? { ...recipientProfile, transactions: recipientProfile.transactions.slice(0, 8) } : null;
      const det = evaluateDeterministic(input, { sender, recipient }, config.risk);
      log.info("risk.deterministic", { txId: tx.txId, decision: det.decision, score: det.score, factors: det.factors.map((f) => f.code) });

      let ai = null;
      let engine = "rules";
      if (riskModel) {
        try {
          ai = await withTimeout(riskModel.analyze(aiInput(input, sender, recipient, det)), config.ai.timeoutMs, "AI timeout");
          engine = riskModel.name;
          log.info("risk.ai.ok", { txId: tx.txId, model: riskModel.name, decision: ai.decision, score: ai.risk_score });
        } catch (e) {
          // No fake AI result: the deterministic engine decides alone.
          tx.aiError = e.message.slice(0, 160);
          engine = "rules-fallback";
          log.warn("risk.ai.failed", { txId: tx.txId, model: riskModel.name, error: tx.aiError });
        }
      }

      const final = finalizeDecision({ det, ai, input });
      const split =
        final.decision === "SPLIT"
          ? { vaultAddress: input.vaultAddress || null, vaultKas: round8(input.amountKas * final.splitRatio), recipientKas: round8(input.amountKas * (1 - final.splitRatio)) }
          : null;

      store.transition(tx, STATUS_FOR_DECISION[final.decision], `ANALYZED ${final.decision} (${final.riskScore}) via ${engine}`, {
        riskScore: final.riskScore,
        aiRiskScore: final.aiRiskScore,
        deterministicRiskScore: final.deterministicRiskScore,
        decision: final.decision,
        originalDecision: final.decision,
        decisionBasis: final.basis,
        reason: final.reason,
        factors: final.factors,
        splitRatio: final.splitRatio,
        split,
        engine,
        // What the AI itself said (advisory), kept separately for the dashboard.
        ai: ai ? { model: riskModel?.name ?? null, decision: ai.decision, riskScore: ai.risk_score, reason: ai.reason, factors: ai.factors } : null,
        onChainContext: {
          sender,
          recipient,
          drainRatio: det.metrics.drainRatio === null ? null : Math.round(det.metrics.drainRatio * 1000) / 1000,
          thresholds: { highKas: det.metrics.highThreshold, criticalKas: det.metrics.criticalThreshold },
          policy: det.policy,
          flags: Object.fromEntries(det.factors.map((f) => [f.code, true])),
        },
      });
      log.info("tx.analyzed", { txId: tx.txId, amountKas: tx.amountKas, decision: tx.decision, risk_score: tx.riskScore, status: tx.status });

      if (isFlagged(tx)) {
        // Alert in the background; give it a short head start so the response can report delivery.
        const tasks = [];
        // Skip the simulated owner DM when the live Telegram group handles the conversation.
        if (notifier.live || !hooks.groupLive) tasks.push(alertOwner(tx));
        if (hooks.onFlagged) tasks.push(hooks.onFlagged(tx).catch((e) => log.error("group.alert.error", { txId: tx.txId, error: e.message })));
        await Promise.race([Promise.all(tasks), new Promise((r) => setTimeout(r, 4000))]);
      }
      return tx;
    } catch (e) {
      if (tx.status === "ANALYZING") store.transition(tx, "FAILED", "ANALYSIS_FAILED", { reason: "Analysis failed; transfer not approved." });
      log.error("tx.analysis_failed", { txId: tx.txId, error: e.message });
      throw e;
    }
  }

  function aiInput(input, sender, recipient, det) {
    return {
      transaction: { amountKas: input.amountKas, network: input.network, hasVault: Boolean(input.vaultAddress) },
      ownerRule: input.rule || "(none)",
      sender: { balanceKas: sender.verified ? sender.balanceKas : "unavailable", drainPercent: det.metrics.drainRatio === null ? "unknown" : Math.round(det.metrics.drainRatio * 1000) / 10 },
      recipient: {
        txCount: recipient.verified ? recipient.txCount : "unavailable",
        isNewAddress: recipient.isNewAddress,
        historyVerified: recipient.verified,
        ...(recipient.fraud ? { fraudEstimatePercent: recipient.fraud.score, fraudSignals: recipient.fraud.signals.map((s) => s.text), trustSignals: recipient.fraud.trust.map((s) => s.text) } : {}),
      },
      thresholdsKas: { high: det.metrics.highThreshold, critical: det.metrics.criticalThreshold },
      deterministicFindings: det.factors.map((f) => f.text),
      deterministicDecision: det.decision,
    };
  }

  // ── Owner messaging ───────────────────────────────────────────────────────
  function record(tx, direction, text, meta = {}) {
    tx.messages.push({ at: new Date().toISOString(), direction, text, ...meta });
    store.touch(tx);
  }

  async function alertOwner(tx) {
    const text = ownerAlertText(tx);
    const r = await notifier.sendOwnerAlert(tx).catch((e) => ({ sent: false, simulated: false, channel: notifier.name, error: e.message }));
    tx.ownerAlert = { sent: r.sent, simulated: r.simulated, channel: r.channel, error: r.error ?? null };
    record(tx, "out", text, { kind: "alert", simulated: r.simulated, delivered: r.sent, buttons: true });
    store.touch(tx, r.sent ? "OWNER_ALERT_SENT" : r.simulated ? "OWNER_ALERT_SIMULATED" : "OWNER_ALERT_FAILED");
    log.info(r.sent ? "zernio.alert.sent" : r.simulated ? "zernio.alert.simulated" : "zernio.alert.failed", { txId: tx.txId, channel: r.channel, error: r.error });
    return r;
  }

  async function confirm(tx, text) {
    const r = await notifier.sendOwnerConfirmation(tx, text).catch((e) => ({ sent: false, simulated: false, error: e.message }));
    if (tx) record(tx, "out", text, { kind: "confirmation", simulated: r.simulated, delivered: r.sent });
    return r;
  }

  // ── Owner commands ────────────────────────────────────────────────────────
  function parseCommand(...parts) {
    const text = parts.filter((p) => typeof p === "string").join(" ").slice(0, 500);
    const upper = text.toUpperCase();
    const found = COMMANDS.filter((c) => new RegExp(`\\b${c}\\b`).test(upper));
    const txId = text.match(/\btx_\d{5}\b/i)?.[0]?.toLowerCase() ?? null;
    return { command: found.length === 1 ? found[0] : null, ambiguous: found.length > 1, txId };
  }

  const ELIGIBLE = {
    APPROVE: ["AWAITING_OWNER"],
    FREEZE: ["AWAITING_OWNER"],
    PUBLISH: ["AWAITING_OWNER", "BLOCKED", "FROZEN", "PUBLISH_FAILED"],
  };

  /** Bind the reply to exactly one transaction, or ask instead of guessing. */
  function resolveTarget(command, txId) {
    if (txId) {
      const tx = store.get(txId);
      return tx ? { tx } : { error: "UNKNOWN_TX", reply: `I couldn't find ${txId}. Check the transaction id in the alert.` };
    }
    const candidates = store.list().filter((t) => ELIGIBLE[command].includes(t.status));
    if (candidates.length === 1) return { tx: candidates[0] };
    if (candidates.length === 0) return { error: "NO_PENDING_TX", reply: `Nothing to ${command.toLowerCase()} right now.` };
    const ids = candidates.slice(0, 5).map((t) => t.txId);
    return { error: "AMBIGUOUS_TX", reply: `${candidates.length} transactions are waiting (${ids.join(", ")}). Reply "${command} ${ids[0]}" with the transaction id.` };
  }

  async function handleOwnerCommand({ text, source }) {
    const { command, ambiguous, txId } = parseCommand(text);
    log.info("owner.reply.received", { source, command, txId, ambiguous });
    if (!command) {
      const reply = ambiguous ? "Send one command at a time: APPROVE, FREEZE or PUBLISH with the transaction id." : 'Unknown command. Reply "APPROVE tx_12345", "FREEZE tx_12345" or "PUBLISH tx_12345".';
      if (txId && store.get(txId)) record(store.get(txId), "in", text, { source });
      await confirm(null, reply);
      return { ok: false, code: ambiguous ? "AMBIGUOUS_COMMAND" : "UNKNOWN_COMMAND", reply };
    }

    const target = resolveTarget(command, txId);
    if (!target.tx) {
      await confirm(null, target.reply);
      return { ok: false, code: target.error, reply: target.reply };
    }
    const tx = target.tx;
    record(tx, "in", text, { source });

    if (command === "APPROVE") return approve(tx);
    if (command === "FREEZE") return freeze(tx);
    return publish(tx);
  }

  async function approve(tx) {
    if (tx.status === "BLOCKED") return refuse(tx, "BLOCK_NOT_APPROVABLE", `${tx.txId} was blocked by a critical security rule and can't be approved from chat. Review it in the KaspaGuard dashboard.`);
    if (!store.canTransition(tx, "ALLOWED") || tx.status !== "AWAITING_OWNER") return refuse(tx, "INVALID_STATE", `${tx.txId} is ${tx.status.toLowerCase().replace("_", " ")} and can't be approved.`);
    store.transition(tx, "ALLOWED", "OWNER_APPROVED", { decision: "ALLOW" });
    // The owner vouched for this transfer: close any open "post a fraud warning?" question.
    if (tx.instagramPrompt?.status === "ASKED") Object.assign(tx.instagramPrompt, { status: "CLOSED", decidedAt: new Date().toISOString() });
    log.info("owner.approved", { txId: tx.txId });
    const reply = `✅ ${tx.txId} approved. The transfer of ${tx.amountKas} KAS is released for signing in your wallet.`;
    await confirm(tx, reply);
    return { ok: true, txId: tx.txId, status: tx.status, decision: tx.decision, reply };
  }

  async function freeze(tx) {
    if (tx.status === "BLOCKED" || tx.status === "FROZEN") return refuse(tx, "ALREADY_BLOCKED", `${tx.txId} is already held. Reply "PUBLISH ${tx.txId}" to warn the community.`);
    if (!store.canTransition(tx, "FROZEN")) return refuse(tx, "INVALID_STATE", `${tx.txId} is ${tx.status.toLowerCase()} and can't be frozen.`);
    store.transition(tx, "FROZEN", "OWNER_FROZE", { decision: "BLOCK" });
    log.info("owner.froze", { txId: tx.txId });
    const reply = `🧊 ${tx.txId} frozen. The transfer will not be broadcast. Reply "PUBLISH ${tx.txId}" to warn the community.`;
    await confirm(tx, reply);
    return { ok: true, txId: tx.txId, status: tx.status, decision: tx.decision, reply };
  }

  async function publish(tx, { customNote = "", notifyOwner = true } = {}) {
    // Idempotency: never create a second post for the same transaction.
    if (tx.status === "PUBLISHED") {
      const reply = tx.instagram.url ? `Already published: ${tx.instagram.url}` : "Already published; the link will follow.";
      return { ok: true, txId: tx.txId, status: tx.status, instagram_url: tx.instagram.url, duplicate: true, reply };
    }
    if (tx.status === "PUBLISHING") return { ok: true, txId: tx.txId, status: tx.status, duplicate: true, reply: "Publication already in progress." };
    if (tx.status === "AWAITING_OWNER") {
      store.transition(tx, "FROZEN", "OWNER_FROZE_VIA_PUBLISH", { decision: "BLOCK" });
    }
    if (!store.canTransition(tx, "PUBLISHING")) return refuse(tx, "INVALID_STATE", `${tx.txId} was not flagged, so there is nothing to publish.`);

    const prior = tx.status;
    store.transition(tx, "PUBLISHING", "INSTAGRAM_PUBLISH_STARTED");
    log.info("instagram.publish.attempt", { txId: tx.txId, provider: social.name });
    try {
      // Public card/caption use the factual rules reason only (the AI commentary stays in the dashboard).
      const card = { riskScore: tx.riskScore, toAddress: tx.toAddress, reason: publicReason(tx), status: prior, customNote };
      const r = await social.publishFraudAlert({
        caption: fraudCaption(card),
        png: social.live ? renderCardPng(card) : null,
        filename: `kaspaguard-${tx.txId}.png`,
        fallbackImageUrl: config.zernio.alertBannerUrl,
      });
      store.transition(tx, "PUBLISHED", social.live ? "INSTAGRAM_PUBLISHED" : "INSTAGRAM_SIMULATED", {
        instagram: { postId: r.postId, url: r.url, status: r.status, error: null, simulated: !social.live, mediaUrl: r.mediaUrl, customNote: customNote || null },
      });
      log.info("instagram.publish.ok", { txId: tx.txId, postId: r.postId, simulated: !social.live });
      const reply = !social.live
        ? "📢 Community alert generated (simulated: Instagram is not connected)."
        : r.url
          ? `✅ Fraud alert published to Instagram!\n${r.url}`
          : "✅ Fraud alert published to Instagram! (link arriving shortly)";
      if (notifyOwner) await confirm(tx, reply);
      if (social.live && !r.url && r.postId) pollPostUrl(tx, notifyOwner);
      return { ok: true, txId: tx.txId, status: tx.status, instagram_url: tx.instagram.url, simulated: !social.live, reply };
    } catch (e) {
      const err = zernioError(e);
      store.transition(tx, "PUBLISH_FAILED", "INSTAGRAM_FAILED", { instagram: { ...tx.instagram, status: "FAILED", error: err } });
      log.error("instagram.publish.failed", { txId: tx.txId, error: err });
      const reply = `⚠️ Instagram publication failed for ${tx.txId}. You can retry with "PUBLISH ${tx.txId}".`;
      if (notifyOwner) await confirm(tx, reply);
      return { ok: false, code: "PUBLISH_FAILED", txId: tx.txId, status: tx.status, error: err, reply };
    }
  }

  async function refuse(tx, code, reply) {
    log.warn("owner.command.refused", { txId: tx.txId, code, status: tx.status });
    await confirm(tx, reply);
    return { ok: false, code, txId: tx.txId, status: tx.status, reply };
  }

  /** Instagram publishes asynchronously on Meta's side; resolve the permalink in the background. */
  async function pollPostUrl(tx, notifyOwner = true) {
    for (let i = 0; i < 15 && !tx.instagram.url; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const { url, status } = await social.getPostUrl(tx.instagram.postId);
        if (url) {
          store.touch(tx, "INSTAGRAM_URL_RESOLVED", { instagram: { ...tx.instagram, url, status: status || "published" } });
          if (notifyOwner) await confirm(tx, `🔗 ${tx.txId} community alert: ${url}`);
          await hooks.onInstagramUrl?.(tx, url);
          return;
        }
        if (status === "failed") {
          store.touch(tx, "INSTAGRAM_REMOTE_FAILED", { instagram: { ...tx.instagram, status: "failed" } });
          return;
        }
      } catch (e) {
        log.warn("instagram.poll.failed", { txId: tx.txId, error: zernioError(e) });
      }
    }
  }

  /** post.published / post.failed webhook from Zernio. */
  function applyPostWebhook(body) {
    const tx = store.list().find((t) => t.instagram.postId && t.instagram.postId === body.post?.id);
    if (!tx) return false;
    const ig = body.post.platforms?.find((p) => p.platform === "instagram");
    const url = ig?.publishedUrl ?? null;
    const isNewUrl = Boolean(url && !tx.instagram.url);
    store.touch(tx, `WEBHOOK_${String(body.event).toUpperCase()}`, {
      instagram: { ...tx.instagram, url: url ?? tx.instagram.url, status: url ? "published" : ig?.error ? "failed" : body.post.status },
    });
    if (isNewUrl) hooks.onInstagramUrl?.(tx, url);
    return true;
  }

  return { analyze, handleOwnerCommand, parseCommand, resolveTarget, applyPostWebhook, publish, isFlagged, record };
}

module.exports = { createFirewall };
