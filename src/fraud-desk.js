// Telegram fraud desk: when a transfer is flagged, ask the connected Telegram group/channel
// whether to post a public fraud warning on Instagram; interpret the reply with the AI model
// (deterministic fallback); publish or skip; confirm back in Telegram.
const log = require("./log");

const PENDING = "ASKED";
const fmtAddr = (a) => String(a || "");

function groupAlertText(tx) {
  return [
    `⚠️ Possible fraud: ${tx.txId}`,
    "",
    `Recipient: ${fmtAddr(tx.toAddress)}`,
    `Amount: ${tx.amountKas} KAS`,
    `Risk: ${tx.riskScore}/100 · ${tx.decision === "BLOCK" ? "BLOCKED before broadcast" : "held for owner approval"}`,
    `Reason: ${tx.reason}`,
    "",
    "This address/transaction may be fraud.",
    "Should I post a fraud warning on Instagram?",
    "",
    "Reply to this message with yes or no.",
    'You can add a note, e.g. "yes, note: reported by several users".',
    `If several alerts are open, include ${tx.txId}.`,
  ].join("\n");
}

function createFraudDesk({ store, firewall, group, interpreter, allowedSenders = [] }) {
  const allowed = allowedSenders.map((s) => s.toLowerCase().replace(/^@/, ""));

  function record(tx, direction, text, meta) {
    firewall.record(tx, direction, text, { channel: "telegram-group", ...meta });
  }

  /** simulateOnly: replies typed in the dashboard/test input never post into the real Telegram group. */
  // Telegram message ids of everything THIS instance posted (→ txId or null), so a reply that
  // quotes someone else's message (e.g. another KaspaGuard instance in the same group) is ignored.
  const ownMessages = new Map();
  let resolving = 0;
  async function trackOwnMessage(postId, txId) {
    resolving++;
    try {
      for (let i = 0; i < 8; i++) {
        await new Promise((res) => setTimeout(res, 1500));
        const id = await group.resolveMessageId(postId).catch(() => null);
        if (id) {
          ownMessages.set(String(id), txId);
          const tx = txId && store.get(txId);
          if (tx?.instagramPrompt?.alertPostId === postId) tx.instagramPrompt.alertMessageId = String(id);
          return;
        }
      }
    } finally {
      resolving--;
    }
  }

  async function post(tx, text, kind, { simulateOnly = false } = {}) {
    const r = simulateOnly ? { sent: false, simulated: true } : await group.send(text);
    if (tx) record(tx, "out", text, { kind, simulated: r.simulated, delivered: r.sent });
    if (!r.sent && !r.simulated) log.warn("group.send.failed", { txId: tx?.txId, error: r.error });
    if (r.sent && r.platformMessageId) ownMessages.set(String(r.platformMessageId), tx?.txId ?? null);
    else if (r.sent && r.postId) trackOwnMessage(r.postId, tx?.txId ?? null);
    return r;
  }

  /** Hook: called by the firewall for every flagged transaction. */
  async function onFlagged(tx) {
    tx.instagramPrompt = { status: PENDING, askedAt: new Date().toISOString(), alertPostId: null, alertMessageId: null, decidedAt: null, customNote: null, interpretedBy: null, reply: null };
    const r = await post(tx, groupAlertText(tx), "group-alert");
    tx.instagramPrompt.alertPostId = r.postId ?? null;
    tx.instagramPrompt.alertMessageId = r.platformMessageId ?? null;
    tx.ownerAlert = r.sent
      ? { sent: true, simulated: false, channel: "telegram-group", error: null }
      : tx.ownerAlert?.sent
        ? tx.ownerAlert
        : { sent: false, simulated: r.simulated, channel: "telegram-group", error: r.error ?? null };
    store.touch(tx, r.sent ? "GROUP_ALERT_SENT" : r.simulated ? "GROUP_ALERT_SIMULATED" : "GROUP_ALERT_FAILED");
    log.info(r.sent ? "group.alert.sent" : r.simulated ? "group.alert.simulated" : "group.alert.failed", { txId: tx.txId, postId: r.postId });
    // Telegram assigns the message id on publish; resolve it in the background for reply binding.
    // (the Telegram message id is resolved in the background by post(), for reply binding)
    return r;
  }

  /** Hook: the Instagram permalink arrived after publishing. */
  async function onInstagramUrl(tx, url) {
    if (tx.instagramPrompt?.status === "APPROVED") await post(tx, `🔗 ${tx.txId} Instagram fraud warning is live: ${url}`, "group-confirmation", { simulateOnly: tx.instagramPrompt.viaSimulation });
  }

  /** Is this Telegram sender allowed to decide? Empty allowlist = anyone in the connected private group. */
  function senderAllowed(sender = {}) {
    if (!allowed.length) return true;
    const ids = [sender.id, sender.username, sender.name].filter(Boolean).map((v) => String(v).toLowerCase().replace(/^@/, ""));
    return ids.some((v) => allowed.includes(v));
  }

  /** Bind the reply to exactly one transaction, or ask instead of guessing. */
  function resolveTarget({ txId, quotedMessageId }) {
    if (txId) {
      const tx = store.get(txId);
      if (!tx?.instagramPrompt) return { error: "UNKNOWN_TX", reply: `I have no open fraud alert for ${txId}.` };
      return { tx };
    }
    if (quotedMessageId) {
      const q = String(quotedMessageId);
      const tx = store.list().find((t) => t.instagramPrompt?.alertMessageId && String(t.instagramPrompt.alertMessageId) === q);
      if (tx) return { tx };
      if (ownMessages.has(q)) {
        const owner = ownMessages.get(q) && store.get(ownMessages.get(q));
        if (owner?.instagramPrompt) return { tx: owner };
      } else if (resolving === 0) {
        // A reply to a message this instance never posted (another KaspaGuard, or another person).
        return { ignore: true };
      }
    }
    let open = store.list().filter((t) => t.instagramPrompt?.status === PENDING);
    // Nothing pending: a reply may be a change of mind on the most recent declined alert.
    if (!open.length) open = store.list().filter((t) => t.instagramPrompt?.status === "DECLINED").slice(0, 1);
    if (open.length === 1) return { tx: open[0] };
    if (!open.length) return { error: "NO_OPEN_ALERT", reply: "There is no open fraud alert waiting for an Instagram decision." };
    const ids = open.slice(0, 5).map((t) => t.txId);
    return { error: "AMBIGUOUS_TX", reply: `${open.length} alerts are open (${ids.join(", ")}). Reply to the alert message, or include the id, e.g. "yes ${ids[0]}".` };
  }

  /**
   * Handle a reply from the Telegram group (or the manual test input).
   * @returns {Promise<{ok:boolean, code?:string, txId?:string, should_post?:boolean|null, custom_note?:string, instagram_url?:string|null, reply:string}>}
   */
  async function handleReply({ text, txId, quotedMessageId, source, sender }) {
    const replyText = String(text || "").trim().slice(0, 1000);
    const opts = { simulateOnly: source === "simulated" };
    if (!replyText) return { ok: false, code: "EMPTY_REPLY", reply: "Empty reply." };
    const explicitId = txId || replyText.match(/\btx_\d{5}\b/i)?.[0]?.toLowerCase() || null;
    const target = resolveTarget({ txId: explicitId, quotedMessageId });
    if (target.ignore) {
      log.info("group.reply.ignored", { reason: "quotes a message this instance did not post", source });
      return { ok: false, code: "NOT_FOR_THIS_INSTANCE", ignored: true, reply: "" };
    }
    if (!target.tx) {
      // In a shared group, "nothing open" / "unknown id" usually means the message is for someone
      // else (another instance or a normal conversation): stay silent on real Telegram traffic.
      const silent = source !== "simulated" && (target.error === "NO_OPEN_ALERT" || target.error === "UNKNOWN_TX");
      if (silent) log.info("group.reply.ignored", { reason: target.error, source });
      else await post(null, target.reply, "group-info", opts);
      return { ok: false, code: target.error, ignored: silent, reply: silent ? "" : target.reply };
    }
    const tx = target.tx;
    record(tx, "in", replyText, { source, sender: sender?.username || sender?.name || sender?.id || null });
    const inbound = tx.messages.at(-1); // gets its interpretation attached below

    const prompt = tx.instagramPrompt;
    // After a "no", a later clear "yes" still publishes (changed mind or a misread answer).
    let changedMind = false;
    if (prompt.status === "DECLINED") {
      const again = await interpreter.interpret({ text: replyText, txId: tx.txId, riskScore: tx.riskScore, decision: tx.decision });
      if (again.should_post === true) {
        changedMind = true;
        prompt.status = PENDING;
        prompt.preset = again;
        store.touch(tx, "INSTAGRAM_DECISION_REOPENED");
      }
    }
    if (prompt.status !== PENDING) {
      const reply =
        prompt.status === "APPROVED"
          ? `${tx.txId}: already handled. ${tx.instagram?.url ? `Post: ${tx.instagram.url}` : "The Instagram warning was published or is in progress."}`
          : prompt.status === "CLOSED"
            ? `${tx.txId}: this transfer was approved, so no fraud warning will be posted.`
            : `${tx.txId}: you chose not to post. Reply "yes" to this alert if you change your mind.`;
      await post(tx, reply, "group-info", opts);
      return { ok: true, duplicate: true, txId: tx.txId, reply, instagram_url: tx.instagram?.url ?? null };
    }

    const r = changedMind ? prompt.preset : await interpreter.interpret({ text: replyText, txId: tx.txId, riskScore: tx.riskScore, decision: tx.decision });
    delete prompt.preset;
    prompt.reply = replyText;
    prompt.interpretedBy = r.engine;
    inbound.interpretation = { should_post: r.should_post, engine: r.engine, note: r.custom_note || null };

    if (r.should_post === null) {
      const reply = `I couldn't tell whether to post the warning for ${tx.txId}. Please reply "yes" or "no".`;
      await post(tx, reply, "group-clarify", opts);
      store.touch(tx, "INSTAGRAM_DECISION_UNCLEAR");
      return { ok: true, txId: tx.txId, should_post: null, custom_note: "", interpreted_by: r.engine, reply };
    }

    if (!r.should_post) {
      Object.assign(prompt, { status: "DECLINED", decidedAt: new Date().toISOString(), viaSimulation: opts.simulateOnly });
      store.touch(tx, "INSTAGRAM_DECLINED");
      const reply = `👍 Understood. No Instagram post for ${tx.txId}. The transfer stays ${tx.status === "BLOCKED" ? "blocked" : tx.status === "AWAITING_OWNER" ? "on hold" : tx.status.toLowerCase()}.`;
      await post(tx, reply, "group-confirmation", opts);
      log.info("instagram.declined", { txId: tx.txId, interpretedBy: r.engine });
      return { ok: true, txId: tx.txId, should_post: false, custom_note: "", interpreted_by: r.engine, reply };
    }

    Object.assign(prompt, { status: "APPROVED", decidedAt: new Date().toISOString(), customNote: r.custom_note || null, viaSimulation: opts.simulateOnly });
    store.touch(tx, "INSTAGRAM_APPROVED_IN_TELEGRAM");
    const result = await firewall.publish(tx, { customNote: r.custom_note, notifyOwner: false });
    let reply;
    if (!result.ok && !result.duplicate) reply = `⚠️ Instagram publication failed for ${tx.txId}: ${result.error || result.reply}`;
    else if (result.simulated) reply = `📢 Fraud warning for ${tx.txId} generated (simulated: Instagram not connected).`;
    else if (tx.instagram.url) reply = `✅ Fraud warning for ${tx.txId} posted on Instagram: ${tx.instagram.url}`;
    else reply = `✅ Fraud warning for ${tx.txId} posted on Instagram. Link coming shortly.`;
    if (r.custom_note) reply += `\nNote included: "${r.custom_note}"`;
    await post(tx, reply, "group-confirmation", opts);
    return { ok: result.ok, txId: tx.txId, should_post: true, custom_note: r.custom_note, interpreted_by: r.engine, status: tx.status, instagram_url: tx.instagram.url, reply };
  }

  return { onFlagged, onInstagramUrl, handleReply, senderAllowed, isFromGroup: (p) => group.isFromGroup(p), live: group.live, groupAlertText };
}

module.exports = { createFraudDesk, groupAlertText };
