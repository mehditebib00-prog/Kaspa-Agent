// Telegram inbox poller: reads replies straight from the Zernio inbox, so the owner's answer
// is picked up even when the public tunnel/webhook is down. The webhook stays the fast path;
// both paths share the same de-duplication keys.
const log = require("./log");

function createInboxPoller({ client, accountId, intervalMs, isActive, since, onMessage }) {
  let timer = null;
  let running = false;
  let failures = 0;

  async function tick() {
    if (running || !isActive()) return;
    running = true;
    try {
      const r = await client.messages.listInboxConversations({ query: { accountId, platform: "telegram", limit: 20 } });
      const convs = r?.data?.data ?? r?.data?.conversations ?? [];
      const cutoff = since();
      for (const c of convs) {
        const conversationId = c.id || c._id;
        if (!conversationId) continue;
        const m = await client.messages.getInboxConversationMessages({ path: { conversationId }, query: { limit: 20 } });
        const msgs = (m?.data?.messages ?? [])
          .filter((x) => x.direction === "incoming" && Date.parse(x.createdAt || x.sentAt) >= cutoff)
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        for (const x of msgs) {
          await onMessage({
            conversationId,
            messageId: String(x.id),
            text: x.message ?? x.text ?? "",
            sender: { id: x.senderId, name: x.senderName },
            source: "telegram-inbox",
          });
        }
      }
      if (failures) log.info("inbox.poll.recovered", { after: failures });
      failures = 0;
    } catch (e) {
      failures++;
      if (failures === 1 || failures % 20 === 0) log.warn("inbox.poll.failed", { error: e.message, failures });
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer || !intervalMs) return;
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
      log.info("inbox.poll.started", { intervalMs });
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
    tick,
  };
}

module.exports = { createInboxPoller };
