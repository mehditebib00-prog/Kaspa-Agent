require("dotenv").config();

const env = (k, d = "") => (process.env[k] ?? d).trim();
const num = (k, d) => {
  const v = Number(env(k, String(d)));
  return Number.isFinite(v) ? v : d;
};
const bool = (k, d) => {
  const v = env(k, d ? "true" : "false").toLowerCase();
  return v === "true" || v === "1" || v === "yes";
};

// Demo mode is the default so a fresh clone runs safely with no configuration.
// Set DEMO_MODE=false for production behaviour (signed webhooks required, no simulated channels).
const demoMode = bool("DEMO_MODE", true);

const config = {
  port: num("PORT", 3001),
  demoMode,
  // In demo mode, the scenario addresses resolve to deterministic fixtures instead of live lookups.
  kaspaMock: bool("KASPA_MOCK", demoMode),

  risk: {
    // DEFAULT_THRESHOLD_KAS is the older name for the high threshold.
    highThresholdKas: num("DEFAULT_HIGH_RISK_THRESHOLD_KAS", num("DEFAULT_THRESHOLD_KAS", 20)),
    criticalThresholdKas: num("DEFAULT_CRITICAL_RISK_THRESHOLD_KAS", 100),
    drainWarnRatio: num("DRAIN_WARN_RATIO", 0.5),
    drainHighRatio: num("DRAIN_HIGH_RATIO", 0.75),
    drainCriticalRatio: num("DRAIN_CRITICAL_RATIO", 0.9),
    limitedHistoryTx: num("LIMITED_HISTORY_TX", 5),
    // Recipient fraud estimate (%) at or above which a transfer is held for owner approval.
    recipientFraudThreshold: num("RECIPIENT_FRAUD_THRESHOLD", 70),
    defaultSplitRatio: num("DEFAULT_SPLIT_RATIO", 0.3),
  },

  limits: {
    maxAmountKas: num("MAX_AMOUNT_KAS", 28_700_000_000), // ~ max KAS supply
    maxRuleLength: num("MAX_RULE_LENGTH", 500),
  },

  ai: {
    provider: env("AI_PROVIDER").toLowerCase(), // groq | gemini | rules | "" (auto)
    timeoutMs: num("AI_TIMEOUT_MS", 8000),
    // A Groq key (gsk_…) pasted into GEMINI_API_KEY is routed to Groq instead of Google.
    geminiKey: env("GEMINI_API_KEY").startsWith("gsk_") ? "" : env("GEMINI_API_KEY"),
    groqKey: env("GROQ_API_KEY") || (env("GEMINI_API_KEY").startsWith("gsk_") ? env("GEMINI_API_KEY") : ""),
    groqModel: env("GROQ_MODEL", "openai/gpt-oss-120b"),
    geminiModel: env("GEMINI_MODEL", "gemini-2.5-flash"),
  },

  zernio: {
    apiKey: env("ZERNIO_API_KEY"),
    msgPlatform: env("ZERNIO_MESSAGING_PLATFORM", "telegram").toLowerCase(),
    msgAccountId: env("ZERNIO_TELEGRAM_ACCOUNT_ID") || env("ZERNIO_WHATSAPP_ACCOUNT_ID"),
    ownerId: env("ZERNIO_OWNER_PHONE"),
    ownerConversationId: env("ZERNIO_OWNER_CONVERSATION_ID"),
    instagramAccountId: env("ZERNIO_INSTAGRAM_ACCOUNT_ID"),
    // Telegram group/channel connected in Zernio: receives fraud alerts and the owner's Instagram decision.
    telegramAccountId: env("ZERNIO_TELEGRAM_ACCOUNT_ID"),
    // Optional comma-separated Telegram user ids/usernames allowed to decide. Empty = anyone in the group.
    telegramAllowedSenders: env("TELEGRAM_ALLOWED_SENDERS").split(",").map((s) => s.trim()).filter(Boolean),
    webhookSecret: env("ZERNIO_WEBHOOK_SECRET"),
    alertBannerUrl: env("ALERT_BANNER_URL", "https://placehold.co/1080x1080/111827/ef4444.png?text=KASPA+FRAUD+ALERT"),
  },

  // Simulated owner replies: demo tool, accepted from localhost only.
  allowSimulatedReplies: bool("ALLOW_MANUAL_REPLIES", demoMode),

  kaspa: {
    mainnetApi: env("KASPA_API_URL", "https://api.kaspa.org").replace(/\/$/, ""),
    testnetApi: env("KASPA_TESTNET_API_URL", "https://api-tn10.kaspa.org").replace(/\/$/, ""),
    timeoutMs: num("KASPA_TIMEOUT_MS", 4000),
  },

  // Poll the Zernio Telegram inbox for replies (ms). Safety net when the webhook tunnel is down. 0 = off.
  inboxPollMs: num("INBOX_POLL_MS", 5000),

  // Mainnet explorer link for broadcast transactions (testnet transactions get no link).
  explorerTxUrl: env("KASPA_EXPLORER_TX_URL", "https://explorer.kaspa.org/txs/"),

  // Zernio webhook name for `npm run public`. Per machine by default, so two PCs sharing one
  // Zernio account never re-point each other's webhook.
  webhookName: env("WEBHOOK_NAME") || `KaspaGuard-${require("node:os").hostname()}`.replace(/[^\w.-]/g, "-").slice(0, 60),

  publicTunnel: bool("PUBLIC_TUNNEL", false),
  tunnelSubdomain: env("TUNNEL_SUBDOMAIN"),
};

// If WhatsApp is the only configured account, default the platform accordingly.
if (!env("ZERNIO_MESSAGING_PLATFORM") && env("ZERNIO_WHATSAPP_ACCOUNT_ID") && !env("ZERNIO_TELEGRAM_ACCOUNT_ID")) {
  config.zernio.msgPlatform = "whatsapp";
}

module.exports = { config, env };
