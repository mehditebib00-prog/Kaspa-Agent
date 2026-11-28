// Zernio adapters. The rest of KaspaGuard talks to these interfaces, never to the raw SDK:
//
// interface NotificationProvider {
//   name; live: boolean;
//   sendOwnerAlert(tx): Promise<SendResult>;
//   sendOwnerConfirmation(tx, text): Promise<SendResult>;
//   sendOwnerText(text): Promise<SendResult>;
//   isFromOwner(webhookPayload): boolean;
//   learnConversation(conversationId): void;
// }
// interface SocialProvider {
//   name; live: boolean;
//   publishFraudAlert({ caption, png, fallbackImageUrl }): Promise<{ postId, url, status, mediaUrl, response }>;
//   getPostUrl(postId): Promise<{ url, status }>;
// }
// SendResult = { sent: boolean, simulated: boolean, channel: string, error?: string }

const { Zernio } = require("@zernio/node");
const log = require("../log");

const zernioError = (e) => (e && (e.statusCode ? `${e.statusCode} ${e.message}` : e.message)) || String(e);

function ownerAlertText(tx) {
  return [
    "🚨 KaspaGuard Alert",
    "",
    `Transaction: ${tx.txId}`,
    "",
    "Attempt:",
    `${tx.amountKas} KAS`,
    "",
    "Recipient:",
    tx.toAddress,
    "",
    "Risk:",
    `${tx.riskScore}/100`,
    "",
    "Decision:",
    tx.decision,
    "",
    "Reason:",
    tx.reason,
    "",
    "Reply:",
    `APPROVE ${tx.txId}`,
    `FREEZE ${tx.txId}`,
    `PUBLISH ${tx.txId}`,
  ].join("\n");
}

function alertButtons(tx) {
  // Payload carries the txId so a tap is always bound to the right transaction.
  const b = [];
  if (tx.status === "AWAITING_OWNER") b.push({ type: "postback", title: "✅ APPROVE", payload: `APPROVE ${tx.txId}` }, { type: "postback", title: "🧊 FREEZE", payload: `FREEZE ${tx.txId}` });
  b.push({ type: "postback", title: "📢 PUBLISH", payload: `PUBLISH ${tx.txId}` });
  return b;
}

function createZernioClient(apiKey) {
  return apiKey ? new Zernio({ apiKey, timeout: 20_000 }) : null;
}

class ZernioNotificationProvider {
  constructor({ client, platform, accountId, ownerId, ownerConversationId }) {
    this.name = `zernio-${platform}`;
    this.live = true;
    this.client = client;
    this.platform = platform;
    this.accountId = accountId;
    this.ownerId = ownerId;
    this.conversationId = ownerConversationId || null;
  }

  learnConversation(id) {
    if (id && id !== this.conversationId) {
      this.conversationId = id;
      log.info("zernio.owner_conversation.learned", { platform: this.platform });
    }
  }

  participantId() {
    return this.platform === "whatsapp" ? this.ownerId.replace(/\D/g, "") : this.ownerId;
  }

  /** Existing conversation first (free text), then Direct Send (WhatsApp), then a new conversation. */
  async send(text, buttons) {
    const wa = this.platform === "whatsapp";
    const attempts = [];
    if (this.conversationId) {
      const path = { conversationId: this.conversationId };
      const base = { accountId: this.accountId, message: text };
      if (buttons) attempts.push(() => this.client.messages.sendInboxMessage({ path, body: { ...base, buttons } }));
      attempts.push(() => this.client.messages.sendInboxMessage({ path, body: base }));
      if (wa) attempts.push(() => this.client.messages.sendInboxMessage({ path, body: { ...base, category: "utility" } }));
    }
    if (this.ownerId) {
      const body = { accountId: this.accountId, participantId: this.participantId(), message: text, ...(wa ? { category: "utility" } : {}) };
      attempts.push(async () => {
        const r = await this.client.messages.createInboxConversation({ body });
        this.learnConversation(r?.data?.data?.conversationId ?? r?.data?.conversationId);
        return r;
      });
    }
    let lastErr = "owner not configured";
    for (const attempt of attempts) {
      try {
        await attempt();
        return { sent: true, simulated: false, channel: this.platform };
      } catch (e) {
        lastErr = zernioError(e);
        log.warn("zernio.send.attempt_failed", { platform: this.platform, error: lastErr });
      }
    }
    return { sent: false, simulated: false, channel: this.platform, error: lastErr };
  }

  sendOwnerAlert(tx) {
    return this.send(ownerAlertText(tx), alertButtons(tx));
  }
  sendOwnerConfirmation(_tx, text) {
    return this.send(text);
  }
  sendOwnerText(text) {
    return this.send(text);
  }

  /** Only the configured owner (by phone/chat id or learned conversation) may issue commands. */
  isFromOwner(payload) {
    const m = payload.message || {};
    const convId = m.conversationId || payload.conversation?.id;
    if (this.conversationId && convId === this.conversationId) return true;
    if (!this.ownerId) return false;
    const owner = this.ownerId.replace(/\D/g, "");
    const ids = [m.sender?.phoneNumber, m.sender?.id, m.sender?.username].filter(Boolean).map(String);
    return ids.some((c) => c === this.ownerId || (owner && c.replace(/\D/g, "") === owner));
  }
}

class ZernioSocialProvider {
  constructor({ client, instagramAccountId }) {
    this.name = "zernio-instagram";
    this.live = true;
    this.client = client;
    this.accountId = instagramAccountId;
  }

  /** Upload the locally rendered PNG through Zernio media (presigned URL). */
  async uploadPng(png, filename) {
    if (!png) throw new Error("PNG renderer unavailable on this platform");
    const { data } = await this.client.media.getMediaPresignedUrl({ body: { filename, contentType: "image/png", size: png.length } });
    if (!data?.uploadUrl || !data?.publicUrl) throw new Error("presign response missing uploadUrl/publicUrl");
    const put = await fetch(data.uploadUrl, { method: "PUT", body: png, headers: { "Content-Type": "image/png" }, signal: AbortSignal.timeout(20_000) });
    if (!put.ok) throw new Error(`media upload failed: HTTP ${put.status}`);
    return data.publicUrl;
  }

  async publishFraudAlert({ caption, png, filename, fallbackImageUrl }) {
    if (!this.accountId) throw new Error("ZERNIO_INSTAGRAM_ACCOUNT_ID not set");
    let mediaUrl = null;
    try {
      mediaUrl = await this.uploadPng(png, filename);
      log.info("instagram.media.uploaded", { filename });
    } catch (e) {
      log.warn("instagram.media.upload_failed", { error: zernioError(e) });
    }
    const create = (url) =>
      this.client.posts.createPost({
        body: {
          content: caption,
          mediaItems: [{ type: "image", url }],
          platforms: [{ platform: "instagram", accountId: this.accountId }],
          publishNow: true,
        },
      });
    let resp;
    try {
      resp = await create(mediaUrl || fallbackImageUrl);
    } catch (e) {
      if (!mediaUrl || !fallbackImageUrl) throw e;
      log.warn("instagram.create_with_card_failed", { error: zernioError(e) });
      mediaUrl = fallbackImageUrl;
      resp = await create(fallbackImageUrl);
    }
    const post = extractPost(resp);
    return { postId: post?._id ?? post?.id ?? null, url: postUrlOf(post), status: post?.status ?? null, mediaUrl: mediaUrl || fallbackImageUrl, response: resp?.data ?? resp };
  }

  async getPostUrl(postId) {
    const post = extractPost(await this.client.posts.getPost({ path: { postId } }));
    return { url: postUrlOf(post), status: post?.status ?? null };
  }
}

/**
 * The Telegram group/channel connected to Zernio (ZERNIO_TELEGRAM_ACCOUNT_ID).
 * Messages are published into the chat with posts.createPost; replies come back as message.received.
 *
 * interface GroupChannel { name; live; send(text) → { sent, simulated, postId, platformMessageId, error }; resolveMessageId(postId); isFromGroup(payload) }
 */
class ZernioTelegramGroupChannel {
  constructor({ client, accountId }) {
    this.name = "zernio-telegram-group";
    this.live = true;
    this.client = client;
    this.accountId = accountId;
  }

  async send(text) {
    try {
      const resp = await this.client.posts.createPost({
        body: {
          content: escapeHtml(text),
          platforms: [{ platform: "telegram", accountId: this.accountId, platformSpecificData: { parseMode: "HTML", disableWebPagePreview: true } }],
          publishNow: true,
        },
      });
      const post = extractPost(resp);
      const tg = post?.platforms?.find((p) => p.platform === "telegram") ?? post?.platforms?.[0];
      return { sent: true, simulated: false, postId: post?._id ?? post?.id ?? null, platformMessageId: tg?.platformPostId ?? null };
    } catch (e) {
      return { sent: false, simulated: false, error: zernioError(e) };
    }
  }

  /** Telegram message id of a published alert (lets "reply to this message" bind to the tx). */
  async resolveMessageId(postId) {
    const post = extractPost(await this.client.posts.getPost({ path: { postId } }));
    const tg = post?.platforms?.find((p) => p.platform === "telegram") ?? post?.platforms?.[0];
    return tg?.platformPostId ?? null;
  }

  isFromGroup(payload) {
    const a = payload.account || {};
    return Boolean(this.accountId) && (a.id === this.accountId || a.accountId === this.accountId);
  }
}

const escapeHtml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function extractPost(resp) {
  const d = resp?.data ?? resp;
  return d?.post ?? d;
}
const postUrlOf = (post) => post?.platforms?.find((p) => p.platformPostUrl || p.publishedUrl)?.platformPostUrl ?? post?.platforms?.find((p) => p.publishedUrl)?.publishedUrl ?? null;

/** Create or re-point the "KaspaGuard" webhook. Secret never leaves the server except to Zernio itself. */
async function syncWebhook(client, { url, secret, name = "KaspaGuard", events }) {
  const list = await client.webhooks.getWebhookSettings({});
  const existing = (list?.data?.webhooks ?? []).find((w) => w.name === name);
  if (existing) {
    await client.webhooks.updateWebhookSettings({ body: { _id: existing._id, url, secret, events, isActive: true } });
    return { id: existing._id, created: false };
  }
  const r = await client.webhooks.createWebhookSettings({ body: { name, url, secret, events, isActive: true } });
  return { id: r?.data?.webhook?._id ?? r?.data?._id ?? null, created: true };
}

module.exports = { createZernioClient, ZernioNotificationProvider, ZernioSocialProvider, ZernioTelegramGroupChannel, syncWebhook, ownerAlertText, zernioError, escapeHtml };
