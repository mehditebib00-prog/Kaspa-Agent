/**
 * KaspaGuard — pre-transaction AI financial firewall for Kaspa (KAS) wallets.
 *
 *   POST /api/analyze            (alias /api/analyzeInput)  score a proposed transfer
 *   GET  /api/tx-status/:txId    live status for polling
 *   GET  /api/txs                recent transactions (dashboard)
 *   POST /api/webhooks/zernio    signed Zernio events, or simulated owner replies from localhost (demo)
 *   POST /api/test-instagram     publish a test fraud alert (localhost only)
 *   GET  /api/alert-card/:txId.(png|svg)
 *   GET  /api/demo/scenarios     deterministic demo scenarios
 *   GET  /api/health
 *
 * Run: npm install && node server.js   (add --public for tunnel + automatic Zernio webhook)
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const cors = require("cors");

const { config } = require("./src/config");
const log = require("./src/log");
const { validateAnalyzeInput, isTxId } = require("./src/validation");
const { parseKaspaAddress } = require("./src/kaspa-address");
const { createKaspaClient } = require("./src/kaspa");
const { createRiskModel, pickProvider } = require("./src/risk/models");
const { createStore } = require("./src/state");
const { createFirewall } = require("./src/firewall");
const { createFraudDesk } = require("./src/fraud-desk");
const { createReplyInterpreter } = require("./src/interpret");
const { createInboxPoller } = require("./src/inbox-poller");
const { createWalletBridge } = require("./src/wallet");
const { createProfiler } = require("./src/profile");
const { renderCardSvg, renderCardPng, fraudCaption } = require("./src/card");
const { SCENARIOS } = require("./src/fixtures");
const { createZernioClient, ZernioNotificationProvider, ZernioSocialProvider, ZernioTelegramGroupChannel, syncWebhook, zernioError } = require("./src/providers/zernio");
const { SimulatedNotificationProvider, SimulatedSocialProvider, SimulatedGroupChannel } = require("./src/providers/simulated");
const { rateLimit, isLocalRequest, clientId, verifyZernioSignature, validateZernioEvent } = require("./src/security");

// ─────────────────────────────────────────────────────────────────────────────
// Wiring
// ─────────────────────────────────────────────────────────────────────────────
const zernio = createZernioClient(config.zernio.apiKey);
const z = config.zernio;
const messagingReady = Boolean(zernio && z.msgAccountId && (z.ownerId || z.ownerConversationId));

const notifier = messagingReady
  ? new ZernioNotificationProvider({ client: zernio, platform: z.msgPlatform, accountId: z.msgAccountId, ownerId: z.ownerId, ownerConversationId: z.ownerConversationId })
  : new SimulatedNotificationProvider();
const instagramProvider = zernio && z.instagramAccountId ? new ZernioSocialProvider({ client: zernio, instagramAccountId: z.instagramAccountId }) : null;
// Outside demo mode there is no simulated publishing: a missing Instagram config is an error.
const social = instagramProvider || (config.demoMode ? new SimulatedSocialProvider() : { name: "none", live: true, publishFraudAlert: async () => { throw new Error("Instagram is not configured"); } });

const store = createStore();
const kaspa = createKaspaClient({ ...config.kaspa, useFixtures: config.kaspaMock });
const riskModel = createRiskModel(config.ai);
const group = zernio && z.telegramAccountId ? new ZernioTelegramGroupChannel({ client: zernio, accountId: z.telegramAccountId }) : new SimulatedGroupChannel();
const hooks = { groupLive: group.live };
const profiler = createProfiler({ kaspa, store, useFixtures: config.kaspaMock });
const firewall = createFirewall({ config, store, kaspa, riskModel, notifier, social, hooks, profiler });
const wallet = createWalletBridge({ store, kaspa, explorerTxUrl: config.explorerTxUrl });
const desk = createFraudDesk({ store, firewall, group, interpreter: createReplyInterpreter(config.ai), allowedSenders: z.telegramAllowedSenders });
hooks.onFlagged = desk.onFlagged;
hooks.onInstagramUrl = desk.onInstagramUrl;

const startedAt = Date.now();

/**
 * One handler for every Telegram group message, whether it arrived by webhook or by inbox polling.
 * De-duplicated on (conversation, Telegram message id) so a reply is never processed twice.
 */
async function handleGroupMessage({ conversationId, messageId, text, sender, quotedMessageId, source, eventId }) {
  if (messageId && !store.markEvent(`tg:${conversationId}:${messageId}`)) return null;
  if (!desk.senderAllowed(sender)) {
    log.warn("webhook.suspicious", { reason: "telegram sender not in TELEGRAM_ALLOWED_SENDERS", sender: sender?.id ?? null, source });
    return null;
  }
  log.info("telegram.reply.received", { source, sender: sender?.name || sender?.username || sender?.id || null, messageId });
  const cmd = firewall.parseCommand(text);
  const result =
    cmd.command === "APPROVE" || cmd.command === "FREEZE"
      ? await firewall.handleOwnerCommand({ text, source })
      : await desk.handleReply({ text, quotedMessageId, source, sender });
  if (result?.txId && eventId) store.get(result.txId)?.processedWebhookIds.push(eventId);
  return result;
}

const inboxPoller =
  group.live && config.inboxPollMs > 0
    ? createInboxPoller({
        client: zernio,
        accountId: z.telegramAccountId,
        intervalMs: config.inboxPollMs,
        // Only while something is waiting for the owner.
        isActive: () => store.list().some((t) => t.instagramPrompt?.status === "ASKED" || t.status === "AWAITING_OWNER"),
        // Never act on messages older than this server run or the oldest open alert.
        since: () => {
          const open = store.list().filter((t) => t.instagramPrompt?.status === "ASKED" || t.status === "AWAITING_OWNER");
          const oldest = Math.min(...open.map((t) => Date.parse(t.instagramPrompt?.askedAt || t.createdAt)));
          return Math.max(startedAt, Number.isFinite(oldest) ? oldest : startedAt);
        },
        onMessage: (m) => handleGroupMessage(m),
      })
    : null;

const publicLink = { url: null, webhookId: null, webhookStatus: "not started", lastEventAt: null, lastEvent: null };

// ─────────────────────────────────────────────────────────────────────────────
// Serialization (stable, additive contracts)
// ─────────────────────────────────────────────────────────────────────────────
function analyzeResponse(tx) {
  return {
    // original contract
    txId: tx.txId,
    risk_score: tx.riskScore,
    decision: tx.decision,
    split_ratio: tx.splitRatio,
    whatsapp_sent: tx.ownerAlert.sent,
    instagram_url: tx.instagram.url,
    reason: tx.reason,
    onChainContext: tx.onChainContext,
    // additive
    status: tx.status,
    ai_risk_score: tx.aiRiskScore,
    deterministic_risk_score: tx.deterministicRiskScore,
    factors: tx.factors,
    decision_basis: tx.decisionBasis,
    engine: tx.engine,
    split: tx.split,
    owner_alert: tx.ownerAlert,
    instagram_decision: tx.instagramPrompt?.status ?? null,
  };
}

function statusResponse(tx) {
  return {
    txId: tx.txId,
    decision: tx.decision,
    risk_score: tx.riskScore,
    instagram_url: tx.instagram.url,
    updated_at: tx.updatedAt,
    status: tx.status,
    factors: tx.factors,
    reason: tx.reason,
    whatsapp_sent: tx.ownerAlert.sent,
    telegram_alert_sent: tx.ownerAlert.channel === "telegram-group" ? tx.ownerAlert.sent : false,
    instagram_status: tx.instagram.status,
    instagram_decision: tx.instagramPrompt?.status ?? null,
    instagram_note: tx.instagramPrompt?.customNote ?? null,
  };
}

const dashboardView = (tx) => ({
  ...analyzeResponse(tx),
  amountKas: tx.amountKas,
  fromAddress: tx.fromAddress,
  toAddress: tx.toAddress,
  rule: tx.rule,
  network: tx.network,
  original_decision: tx.originalDecision,
  ai_error: tx.aiError,
  ai: tx.ai,
  instagram: tx.instagram,
  instagram_prompt: tx.instagramPrompt,
  on_chain: tx.onChain,
  recipient_profile: tx.recipientProfile,
  messages: tx.messages,
  history: tx.history,
  created_at: tx.createdAt,
  updated_at: tx.updatedAt,
});

// ─────────────────────────────────────────────────────────────────────────────
// HTTP
// ─────────────────────────────────────────────────────────────────────────────
const app = express();
app.disable("x-powered-by");
app.use(cors());
app.use(express.json({ limit: "16kb", verify: (req, _res, buf) => (req.rawBody = buf) }));
app.use(express.static(path.join(__dirname, "public")));

const limits = {
  analyze: rateLimit({ name: "analyze", windowMs: 60_000, max: 30 }),
  webhook: rateLimit({ name: "webhook", windowMs: 60_000, max: 120 }),
  testInstagram: rateLimit({ name: "test-instagram", windowMs: 10 * 60_000, max: 3 }),
  wallet: rateLimit({ name: "wallet", windowMs: 60_000, max: 30 }),
};

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    demoMode: config.demoMode,
    network: config.demoMode ? "TESTNET (demo)" : "MAINNET/TESTNET (live lookups)",
    kaspaData: config.kaspaMock ? "demo fixtures for scenario addresses, live API otherwise" : "live Kaspa API",
    engine: riskModel ? riskModel.name : "rules",
    zernio: { connected: Boolean(zernio) },
    messaging: { live: notifier.live, provider: notifier.name, platform: z.msgPlatform, accountConfigured: Boolean(z.msgAccountId), ownerConfigured: Boolean(z.ownerId) },
    instagram: { live: social.live && Boolean(instagramProvider), configured: Boolean(z.instagramAccountId) },
    telegramGroup: { live: group.live, configured: Boolean(z.telegramAccountId), senderAllowlist: z.telegramAllowedSenders.length > 0 },
    ai: aiInfo(),
    inboxPoller: { enabled: Boolean(inboxPoller), intervalMs: inboxPoller ? config.inboxPollMs : 0 },
    setup: setupChecklist(),
    replyInterpreter: pickProvider(config.ai) || "rules",
    webhook: { ...publicLink, signatureCheck: Boolean(config.zernio.webhookSecret) },
    thresholds: { highKas: config.risk.highThresholdKas, criticalKas: config.risk.criticalThresholdKas },
    transactions: store.txs.size,
  });
});

app.get("/api/demo/scenarios", (_req, res) => {
  res.json({ demoMode: config.demoMode, scenarios: config.kaspaMock ? SCENARIOS : [] });
});

async function analyzeHandler(req, res) {
  const v = validateAnalyzeInput(req.body, config.limits);
  if (!v.ok) {
    log.warn("analyze.rejected", { client: clientId(req), errors: v.errors });
    return res.status(400).json({ error: "Invalid input", details: v.errors });
  }
  try {
    const tx = await firewall.analyze(v.value);
    res.json(analyzeResponse(tx));
  } catch (e) {
    res.status(500).json({ error: "Analysis failed", detail: "The transfer was not approved." });
  }
}
app.post("/api/analyze", limits.analyze, analyzeHandler);
app.post("/api/analyzeInput", limits.analyze, analyzeHandler); // compatibility alias

app.get("/api/tx-status/:txId", (req, res) => {
  if (!isTxId(req.params.txId)) return res.status(400).json({ error: "Malformed txId" });
  const tx = store.get(req.params.txId);
  if (!tx) return res.status(404).json({ error: "Unknown txId" });
  res.json(statusResponse(tx));
});

// ── Kasware wallet bridge: release allowed transfers, record + verify the broadcast ──
app.get("/api/txs/:txId/release", limits.wallet, (req, res) => {
  if (!isTxId(req.params.txId)) return res.status(400).json({ error: "Malformed txId" });
  const tx = store.get(req.params.txId);
  if (!tx) return res.status(404).json({ error: "Unknown txId" });
  const r = wallet.release(tx);
  res.status(r.ok ? 200 : 409).json(r);
});

app.post("/api/txs/:txId/broadcast", limits.wallet, (req, res) => {
  if (!isTxId(req.params.txId)) return res.status(400).json({ error: "Malformed txId" });
  const tx = store.get(req.params.txId);
  if (!tx) return res.status(404).json({ error: "Unknown txId" });
  const r = wallet.recordBroadcast(tx, req.body?.txIds);
  if (!r.ok) log.warn("wallet.broadcast.rejected", { txId: tx.txId, code: r.code, client: clientId(req) });
  res.status(r.ok ? 200 : r.code === "NOT_RELEASABLE" ? 409 : 400).json(r);
});

// ── Address analysis: account summary, recent transactions and fraud estimate ──
app.get("/api/address/:address/profile", limits.wallet, async (req, res) => {
  const parsed = parseKaspaAddress(req.params.address);
  if (!parsed.valid) return res.status(400).json({ error: `Invalid Kaspa address (${parsed.error})` });
  try {
    res.json(await profiler.profile(req.params.address));
  } catch (e) {
    log.error("profile.failed", { error: e.message });
    res.status(502).json({ error: "Could not analyze this address right now" });
  }
});

app.get("/api/txs", (_req, res) => {
  res.json({ txs: store.list().slice(0, 30).map(dashboardView) });
});

app.post("/api/webhooks/zernio", limits.webhook, async (req, res) => {
  const body = req.body;

  // ── Simulated owner reply (demo): explicitly marked, localhost only ──
  const simulated =
    req.get("x-kaspaguard-simulated") === "1" || (body && (typeof body.reply === "string" || typeof body.replyText === "string") && body.event === undefined);
  if (simulated) {
    if (!config.allowSimulatedReplies) return res.status(403).json({ error: "Simulated replies are disabled" });
    if (!isLocalRequest(req)) {
      log.warn("webhook.suspicious", { reason: "simulated reply from non-local client", client: clientId(req) });
      return res.status(403).json({ error: "Simulated replies are only accepted from localhost" });
    }
    if (body.txId !== undefined && !isTxId(body.txId)) return res.status(400).json({ error: "Malformed txId" });
    // { txId, replyText }: simulates a reply in the Telegram group (AI-interpreted Instagram decision).
    if (typeof body?.replyText === "string") {
      const replyText = body.replyText.trim();
      if (!replyText || replyText.length > 1000) return res.status(400).json({ error: "replyText must be 1-1000 characters" });
      const result = await desk.handleReply({ text: replyText, txId: body.txId, source: "simulated" });
      return res.status(result.ok ? 200 : 409).json({ source: "simulated-telegram", ...result });
    }
    const reply = typeof body?.reply === "string" ? body.reply.trim() : "";
    if (!reply || reply.length > 100) return res.status(400).json({ error: "reply must be 1-100 characters" });
    const result = await firewall.handleOwnerCommand({ text: body.txId ? `${reply} ${body.txId}` : reply, source: "simulated" });
    return res.status(result.ok ? 200 : 409).json({ source: "simulated", ...result });
  }

  // ── Real Zernio traffic ──
  if (config.zernio.webhookSecret) {
    if (!verifyZernioSignature(req.rawBody, req.get("x-zernio-signature"), config.zernio.webhookSecret)) {
      log.warn("webhook.suspicious", { reason: "invalid signature", client: clientId(req) });
      return res.status(401).json({ error: "Invalid signature" });
    }
  } else if (!config.demoMode) {
    log.warn("webhook.rejected", { reason: "ZERNIO_WEBHOOK_SECRET not configured" });
    return res.status(503).json({ error: "Webhook secret not configured" });
  }
  const shapeError = validateZernioEvent(body);
  if (shapeError) {
    log.warn("webhook.suspicious", { reason: shapeError, client: clientId(req) });
    return res.status(400).json({ error: shapeError });
  }

  // Zernio wants a 2xx within 5s: acknowledge, then process.
  res.status(200).json({ received: true });

  try {
    const eventId = body.id || req.get("x-zernio-event-id");
    if (!store.markEvent(eventId)) return log.info("webhook.duplicate", { eventId });
    if (body.message?.id && !store.markEvent(`msg:${body.message.id}`)) return log.info("webhook.duplicate_message", { messageId: body.message.id });
    Object.assign(publicLink, { lastEventAt: new Date().toISOString(), lastEvent: body.event });
    log.info("webhook.received", { zernioEvent: body.event, eventId });

    if (body.event.startsWith("post.")) return firewall.applyPostWebhook(body);
    if (body.event !== "message.received" || body.message.direction === "outgoing") return;
    const md = body.metadata || {};
    const text = [md.interactiveId, md.buttonPayload, md.callbackData, md.postbackPayload, md.quickReplyPayload, body.message.text].filter((x) => typeof x === "string").join(" ");

    // Reply in the connected Telegram group/channel → Instagram decision (or an explicit APPROVE/FREEZE).
    if (desk.isFromGroup(body)) {
      await handleGroupMessage({
        conversationId: body.message.conversationId,
        messageId: body.message.platformMessageId ?? body.message.id,
        text,
        sender: body.message.sender,
        quotedMessageId: md.quotedMessageId ?? md.quotedMessage?.platformMessageId ?? null,
        source: "telegram-webhook",
        eventId,
      });
      return;
    }

    if (!notifier.isFromOwner(body)) {
      return log.warn("webhook.suspicious", { reason: "message from non-owner", sender: body.message.sender?.id ?? null });
    }
    notifier.learnConversation(body.message.conversationId);
    const result = await firewall.handleOwnerCommand({ text, source: "zernio" });
    if (result.txId) store.get(result.txId)?.processedWebhookIds.push(eventId);
  } catch (e) {
    log.error("webhook.processing_failed", { error: e.message });
  }
});

app.post("/api/test-instagram", limits.testInstagram, async (req, res) => {
  if (!isLocalRequest(req)) {
    log.warn("test_instagram.suspicious", { client: clientId(req) });
    return res.status(403).json({ ok: false, code: "LOCAL_ONLY", error: "This route only accepts requests from localhost" });
  }
  if (!instagramProvider) return res.status(400).json({ ok: false, code: "INSTAGRAM_NOT_CONFIGURED", error: "Set ZERNIO_API_KEY and ZERNIO_INSTAGRAM_ACCOUNT_ID" });
  const card = {
    riskScore: 94,
    toAddress: "kaspatest:qqrswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswpc8qurswcfz9hd25",
    reason: "TEST ALERT: verifying the KaspaGuard Instagram integration. Not a real incident.",
    status: "BLOCKED",
  };
  log.info("instagram.publish.attempt", { test: true });
  try {
    const r = await instagramProvider.publishFraudAlert({ caption: fraudCaption(card), png: renderCardPng(card), filename: `kaspaguard-test-${Date.now()}.png`, fallbackImageUrl: config.zernio.alertBannerUrl });
    log.info("instagram.publish.ok", { test: true, postId: r.postId });
    res.json({ ok: true, postId: r.postId, instagram_url: r.url, status: r.status, mediaUrl: r.mediaUrl, zernio: r.response });
  } catch (e) {
    log.error("instagram.publish.failed", { test: true, error: zernioError(e) });
    res.status(502).json({ ok: false, code: "ZERNIO_PUBLISH_FAILED", error: zernioError(e), fields: e?.fields ?? null });
  }
});

app.get(/^\/api\/alert-card\/(tx_\d{5})\.(png|svg)$/, (req, res) => {
  const tx = store.get(req.params[0]);
  if (!tx || tx.riskScore === null) return res.status(404).end();
  const card = { riskScore: tx.riskScore, toAddress: tx.toAddress, reason: String(tx.reason).split(" AI: ")[0], status: tx.status };
  if (req.params[1] === "svg") return res.type("image/svg+xml").send(renderCardSvg(card));
  const png = renderCardPng(card);
  if (!png) return res.redirect(302, `/api/alert-card/${tx.txId}.svg`); // native renderer unavailable on this platform
  res.type("image/png").send(png);
});

app.use((err, _req, res, _next) => {
  if (err.type === "entity.too.large") return res.status(413).json({ error: "Payload too large" });
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Malformed JSON" });
  log.error("http.error", { error: err.message });
  res.status(500).json({ error: "Internal error" });
});

// ─────────────────────────────────────────────────────────────────────────────
// Public mode: tunnel + automatic Zernio webhook
// ─────────────────────────────────────────────────────────────────────────────
function persistEnv(key, value) {
  const file = path.join(__dirname, ".env");
  let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const re = new RegExp(`^${key}=.*$`, "m");
  const line = `${key}=${value}`;
  text = re.test(text) ? text.replace(re, line) : `${text.replace(/\n?$/, "\n")}${line}\n`;
  fs.writeFileSync(file, text);
}

/** Opens the tunnel, re-points the webhook, and reopens automatically when the tunnel drops. */
async function goPublic() {
  const localtunnel = require("localtunnel");
  let tunnel = null;
  let reopening = false;
  const reopen = (why) => {
    if (reopening) return;
    reopening = true;
    publicLink.webhookStatus = "tunnel reconnecting";
    log.warn("tunnel.reopen", { why });
    try { tunnel?.close(); } catch {}
    setTimeout(() => { reopening = false; open().catch((e) => { log.error("tunnel.open.failed", { error: e.message }); setTimeout(() => reopen("open failed"), 10_000); }); }, 3000);
  };
  async function open() {
    publicLink.webhookStatus = "opening tunnel";
    tunnel = await localtunnel({ port: config.port, subdomain: config.tunnelSubdomain || undefined });
    const t = tunnel;
    log.info("tunnel.open", { url: t.url });
    t.on("close", () => { if (t === tunnel) reopen("closed"); });
    t.on("error", (e) => log.warn("tunnel.error", { error: e.message }));
    await syncPublicWebhook(t.url);
  }
  // Watchdog: localtunnel can silently stop forwarding (Zernio then sees 408/503).
  setInterval(async () => {
    if (!tunnel || reopening) return;
    try {
      const r = await fetch(`${tunnel.url}/api/health`, { headers: { "bypass-tunnel-reminder": "1" }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) reopen(`health HTTP ${r.status}`);
    } catch (e) {
      reopen(`health ${e.name}`);
    }
  }, 45_000).unref();
  await open();
}

async function syncPublicWebhook(tunnelUrl) {
  if (!zernio) return void (publicLink.webhookStatus = "zernio not configured");
  const tunnel = { url: tunnelUrl };
  try {
    if (!config.zernio.webhookSecret) {
      config.zernio.webhookSecret = crypto.randomBytes(24).toString("hex");
      persistEnv("ZERNIO_WEBHOOK_SECRET", config.zernio.webhookSecret);
      log.info("webhook.secret.generated", { savedTo: ".env" });
    }
    const url = `${tunnel.url}/api/webhooks/zernio`;
    const { id, created } = await syncWebhook(zernio, { url, secret: config.zernio.webhookSecret, name: config.webhookName, events: ["message.received", "post.published", "post.failed", "post.partial"] });
    Object.assign(publicLink, { url, webhookId: id, webhookStatus: "active" });
    log.info(created ? "webhook.created" : "webhook.updated", { id, url });
    if (id) await zernio.webhooks.testWebhook({ body: { webhookId: id } }).catch((e) => log.warn("webhook.test.failed", { error: zernioError(e) }));
  } catch (e) {
    publicLink.webhookStatus = `sync failed: ${zernioError(e)}`;
    log.error("webhook.sync.failed", { error: zernioError(e) });
  }
}

function aiInfo() {
  const provider = pickProvider(config.ai) || "rules";
  const model =
    provider === "groq" ? require("./src/risk/groq").getSelectedModel() || config.ai.groqModel : provider === "gemini" ? config.ai.geminiModel : null;
  return { provider, model, timeoutMs: config.ai.timeoutMs };
}

/** What works right now, and how to enable the rest. Shown at startup and in the dashboard. */
let pngOkCache;
function setupChecklist() {
  pngOkCache ??= Boolean(renderCardPng({ riskScore: 1, toAddress: "kaspatest:x", reason: "check", status: "BLOCKED" }));
  const pngOk = pngOkCache;
  const ai = aiInfo();
  return [
    { id: "core", label: "Firewall core", ok: true, detail: "Validation, deterministic rules, decision engine, state machine" },
    { id: "kaspa", label: "Kaspa data", ok: true, detail: config.kaspaMock ? "Demo fixtures for scenario addresses; live api.kaspa.org for others" : "Live api.kaspa.org / TN10" },
    { id: "ai", label: "AI risk layer", ok: ai.provider !== "rules", detail: ai.provider === "rules" ? "Rules only" : `${ai.provider}${ai.model ? ` · ${ai.model}` : ""}`, hint: "Add GROQ_API_KEY to .env (free at console.groq.com)" },
    { id: "zernio", label: "Zernio", ok: Boolean(zernio), detail: zernio ? "API key set" : "Not configured: channels are simulated", hint: "Add ZERNIO_API_KEY to .env" },
    { id: "telegram", label: "Telegram group", ok: group.live, detail: group.live ? "Fraud alerts go to the connected group" : "Simulated in the dashboard", hint: "Add ZERNIO_TELEGRAM_ACCOUNT_ID (Telegram account connected in Zernio)" },
    { id: "instagram", label: "Instagram", ok: Boolean(instagramProvider), detail: instagramProvider ? "Community warnings publish for real" : "Simulated (nothing is posted)", hint: "Add ZERNIO_INSTAGRAM_ACCOUNT_ID" },
    { id: "webhook", label: "Public webhook", ok: publicLink.webhookStatus === "active", detail: publicLink.webhookStatus === "active" ? "Signed Zernio webhook via tunnel" : group.live ? "Local only; Telegram replies still arrive via inbox polling" : "Local only", hint: "Run npm run public" },
    { id: "png", label: "Card renderer", ok: pngOk, detail: pngOk ? "PNG cards rendered locally" : "SVG preview only; Instagram uses ALERT_BANNER_URL", hint: "Platform without a prebuilt @resvg/resvg-js binary" },
  ];
}

function printBanner() {
  if (process.env.NODE_ENV === "test") return;
  const rows = setupChecklist().map((c) => `  ${c.ok ? "✓" : "•"} ${c.label.padEnd(15)} ${c.detail}${!c.ok && c.hint ? `\n    ↳ ${c.hint}` : ""}`);
  console.log(`\n  KaspaGuard  ·  http://localhost:${config.port}  ·  ${config.demoMode ? "DEMO MODE (testnet fixtures, no funds move)" : "PRODUCTION MODE"}\n\n${rows.join("\n")}\n`);
}

if (require.main === module) {
  const server = app.listen(config.port, () => {
    printBanner();
    log.info("server.started", {
      url: `http://localhost:${config.port}`,
      demoMode: config.demoMode,
      engine: riskModel ? riskModel.name : "rules",
      messaging: notifier.name,
      instagram: instagramProvider ? "zernio" : social.name,
      signedWebhooks: Boolean(config.zernio.webhookSecret),
    });
    if (process.argv.includes("--public") || config.publicTunnel) goPublic().catch((e) => log.error("tunnel.start.failed", { error: e.message }));
    inboxPoller?.start();
  });
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") console.error(`\n✗ Port ${config.port} is already in use. Stop the other process or set another port in .env, e.g. PORT=3002\n`);
    else console.error(e);
    process.exit(1);
  });
}

module.exports = { app, store, firewall };
