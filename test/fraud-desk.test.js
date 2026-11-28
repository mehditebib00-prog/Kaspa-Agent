process.env.NODE_ENV = "test";
const test = require("node:test");
const assert = require("node:assert/strict");
const { ruleInterpret, sanitizeNote, validate } = require("../src/interpret");
const { createStore } = require("../src/state");
const { createFirewall } = require("../src/firewall");
const { createFraudDesk } = require("../src/fraud-desk");
const { createKaspaClient } = require("../src/kaspa");
const { SCENARIOS } = require("../src/fixtures");

const config = {
  risk: { highThresholdKas: 20, criticalThresholdKas: 100, drainWarnRatio: 0.5, drainHighRatio: 0.75, drainCriticalRatio: 0.9, limitedHistoryTx: 5, defaultSplitRatio: 0.3 },
  ai: { timeoutMs: 200 },
  zernio: { alertBannerUrl: "https://example.invalid/banner.png" },
};
const scenario = (id) => ({ vaultAddress: "", network: "testnet", ...SCENARIOS.find((s) => s.id === id).input });

function setup({ interpreter } = {}) {
  const store = createStore();
  const kaspa = createKaspaClient({ mainnetApi: "http://127.0.0.1:9", testnetApi: "http://127.0.0.1:9", timeoutMs: 50, useFixtures: true });
  const groupMsgs = [];
  let msgId = 1000;
  const group = {
    name: "fake-group",
    live: true,
    send: async (text) => (groupMsgs.push(text), { sent: true, simulated: false, postId: `post_${msgId}`, platformMessageId: String(msgId++) }),
    resolveMessageId: async () => null,
    isFromGroup: () => true,
  };
  const posts = [];
  const social = {
    name: "fake-ig",
    live: true,
    publishFraudAlert: async (a) => (posts.push(a), { postId: `ig${posts.length}`, url: `https://instagram.example/p/${posts.length}`, status: "published", mediaUrl: "m" }),
    getPostUrl: async () => ({ url: null }),
  };
  const notifier = { name: "sim", live: false, sendOwnerAlert: async () => ({ sent: false, simulated: true }), sendOwnerConfirmation: async () => ({ sent: false, simulated: true }) };
  const hooks = { groupLive: true };
  const firewall = createFirewall({ config, store, kaspa, riskModel: null, notifier, social, hooks });
  const desk = createFraudDesk({ store, firewall, group, interpreter: interpreter || { interpret: async ({ text }) => ({ ...ruleInterpret(text), engine: "rules" }) } });
  hooks.onFlagged = desk.onFlagged;
  hooks.onInstagramUrl = desk.onInstagramUrl;
  return { store, firewall, desk, groupMsgs, posts };
}

test("rule interpreter: yes / no / unclear, negation wins, note extraction", () => {
  assert.equal(ruleInterpret("yes post it").should_post, true);
  assert.equal(ruleInterpret("Oui 👍").should_post, true);
  assert.equal(ruleInterpret("no").should_post, false);
  assert.equal(ruleInterpret("don't post it").should_post, false, "negation wins over 'post'");
  assert.equal(ruleInterpret("hmm let me think").should_post, null);
  const r = ruleInterpret("yes, note: reported by several users in our chat");
  assert.equal(r.should_post, true);
  assert.equal(r.custom_note, "reported by several users in our chat");
  assert.equal(ruleInterpret('go ahead "seen in phishing DMs"').custom_note, "seen in phishing DMs");
  assert.equal(ruleInterpret("no, note: whatever").custom_note, "", "no note when declining");
});

test("notes are sanitized before going into a public post", () => {
  assert.equal(sanitizeNote("visit https://evil.example/claim now"), "visit now");
  assert.equal(sanitizeNote("call +33 6 12 34 56 78"), "call");
  assert.equal(sanitizeNote("<script>x</script>").includes("<"), false);
  assert.equal(sanitizeNote("a".repeat(500)).length, 200);
});

test("AI interpreter output is validated strictly", () => {
  assert.deepEqual(validate({ intent: "yes", custom_note: "reported twice" }), { should_post: true, custom_note: "reported twice" });
  assert.equal(validate({ intent: "unclear", custom_note: "" }).should_post, null);
  assert.throws(() => validate({ intent: "maybe", custom_note: "" }));
  assert.throws(() => validate({ intent: "yes" }));
});

test("flagged transfer posts a Telegram alert asking about Instagram; safe transfer does not", async () => {
  const { firewall, groupMsgs } = setup();
  const safe = await firewall.analyze(scenario("safe"));
  assert.equal(safe.instagramPrompt, null);
  assert.equal(groupMsgs.length, 0);
  const crit = await firewall.analyze(scenario("critical"));
  assert.equal(crit.instagramPrompt.status, "ASKED");
  assert.equal(groupMsgs.length, 1);
  assert.match(groupMsgs[0], /may be fraud/);
  assert.match(groupMsgs[0], /Should I post a fraud warning on Instagram\?/);
  assert.ok(groupMsgs[0].includes(crit.toAddress));
  const medium = await firewall.analyze(scenario("medium"));
  assert.equal(medium.instagramPrompt.status, "ASKED", "PENDING_2FA is flagged too");
});

test("yes → Instagram post with the custom note, tx-status url updated, confirmed in Telegram", async () => {
  const { firewall, desk, groupMsgs, posts } = setup();
  const tx = await firewall.analyze(scenario("critical"));
  const r = await desk.handleReply({ text: "yes, note: reported by 3 users", source: "test" });
  assert.equal(r.ok, true);
  assert.equal(r.should_post, true);
  assert.equal(posts.length, 1);
  assert.match(posts[0].caption, /Owner note:\nreported by 3 users/);
  assert.ok(posts[0].caption.includes(tx.toAddress));
  assert.match(posts[0].caption, new RegExp(`Risk: ${tx.riskScore}/100`));
  assert.equal(tx.instagram.url, "https://instagram.example/p/1");
  assert.equal(tx.status, "PUBLISHED");
  assert.match(groupMsgs.at(-1), /posted on Instagram: https:\/\/instagram.example\/p\/1/);
  // A second "yes" doesn't create a second post.
  const again = await desk.handleReply({ text: `yes ${tx.txId}`, source: "test" });
  assert.equal(again.duplicate, true);
  assert.equal(posts.length, 1);
});

test("no → no Instagram post, confirmed in Telegram, transfer stays blocked", async () => {
  const { firewall, desk, groupMsgs, posts } = setup();
  const tx = await firewall.analyze(scenario("critical"));
  const r = await desk.handleReply({ text: "no, don't post", source: "test" });
  assert.equal(r.should_post, false);
  assert.equal(posts.length, 0);
  assert.equal(tx.instagramPrompt.status, "DECLINED");
  assert.equal(tx.status, "BLOCKED");
  assert.match(groupMsgs.at(-1), /No Instagram post/);
});

test("unclear reply asks again and keeps the alert open", async () => {
  const { firewall, desk, posts } = setup();
  const tx = await firewall.analyze(scenario("critical"));
  const r = await desk.handleReply({ text: "who sent this?", source: "test" });
  assert.equal(r.should_post, null);
  assert.equal(tx.instagramPrompt.status, "ASKED");
  assert.equal(posts.length, 0);
});

test("reply binding: Telegram reply-to wins; several open alerts without id → ask", async () => {
  const { firewall, desk, posts } = setup();
  const a = await firewall.analyze(scenario("critical"));
  const b = await firewall.analyze(scenario("critical"));
  const ambiguous = await desk.handleReply({ text: "yes", source: "test" });
  assert.equal(ambiguous.code, "AMBIGUOUS_TX");
  assert.equal(posts.length, 0);
  const byQuote = await desk.handleReply({ text: "no", quotedMessageId: b.instagramPrompt.alertMessageId, source: "test" });
  assert.equal(byQuote.txId, b.txId);
  assert.equal(b.instagramPrompt.status, "DECLINED");
  assert.equal(a.instagramPrompt.status, "ASKED");
  const byId = await desk.handleReply({ text: `yes ${a.txId}`, source: "test" });
  assert.equal(byId.txId, a.txId);
  assert.equal(posts.length, 1);
});

test("interpreter failure never posts: unclear → ask again", async () => {
  const { firewall, desk, posts } = setup({ interpreter: { interpret: async () => ({ should_post: null, custom_note: "", engine: "rules-fallback" }) } });
  await firewall.analyze(scenario("critical"));
  const r = await desk.handleReply({ text: "yes!!!", source: "test" });
  assert.equal(r.should_post, null);
  assert.equal(posts.length, 0);
});

test("sender allowlist", () => {
  const { store, firewall } = setup();
  const d = createFraudDesk({ store, firewall, group: { isFromGroup: () => true, live: true }, interpreter: {}, allowedSenders: ["@alice", "12345"] });
  assert.equal(d.senderAllowed({ username: "alice" }), true);
  assert.equal(d.senderAllowed({ id: "12345" }), true);
  assert.equal(d.senderAllowed({ username: "mallory", id: "999" }), false);
});

test("simulated replies never post into the real Telegram group", async () => {
  const { firewall, desk, groupMsgs } = setup();
  const tx = await firewall.analyze(scenario("critical"));
  const before = groupMsgs.length; // the alert itself
  await desk.handleReply({ text: "no", txId: tx.txId, source: "simulated" });
  assert.equal(groupMsgs.length, before, "no group message for a simulated reply");
  const last = tx.messages.at(-1);
  assert.equal(last.simulated, true);
  assert.equal(last.delivered, false);
  // A real Telegram reply on another alert does post the confirmation.
  const tx2 = await firewall.analyze(scenario("critical"));
  const n = groupMsgs.length;
  await desk.handleReply({ text: "no", txId: tx2.txId, source: "telegram-inbox" });
  assert.equal(groupMsgs.length, n + 1);
});

test("inbox poller: only incoming messages after the cutoff, oldest first", async () => {
  const { createInboxPoller } = require("../src/inbox-poller");
  const now = Date.now();
  const client = {
    messages: {
      listInboxConversations: async () => ({ data: { data: [{ id: "conv1" }] } }),
      getInboxConversationMessages: async () => ({
        data: {
          messages: [
            { id: "3", direction: "incoming", message: "yes", senderId: "1", senderName: "Owner", createdAt: new Date(now + 2000).toISOString() },
            { id: "1", direction: "incoming", message: "old yes", senderId: "1", createdAt: new Date(now - 60_000).toISOString() },
            { id: "2", direction: "outgoing", message: "⚠️ Possible fraud", createdAt: new Date(now + 1000).toISOString() },
            { id: "4", direction: "incoming", message: "note: hi", senderId: "1", createdAt: new Date(now + 1500).toISOString() },
          ],
        },
      }),
    },
  };
  const got = [];
  const p = createInboxPoller({ client, accountId: "acc", intervalMs: 0, isActive: () => true, since: () => now, onMessage: async (m) => got.push(m) });
  await p.tick();
  assert.deepEqual(got.map((m) => m.messageId), ["4", "3"]);
  assert.equal(got[1].text, "yes");
  assert.equal(got[1].sender.name, "Owner");
  const idle = createInboxPoller({ client, accountId: "acc", intervalMs: 0, isActive: () => false, since: () => now, onMessage: async (m) => got.push(m) });
  await idle.tick();
  assert.equal(got.length, 2, "idle poller does nothing");
});

test("AI provider selection: explicit choice, then Groq > Gemini", () => {
  const { pickProvider } = require("../src/risk/models");
  assert.equal(pickProvider({ provider: "", geminiKey: "g", groqKey: "q" }), "groq");
  assert.equal(pickProvider({ provider: "", geminiKey: "g" }), "gemini");
  assert.equal(pickProvider({ provider: "gemini", geminiKey: "g", groqKey: "q" }), "gemini");
  assert.equal(pickProvider({ provider: "rules", groqKey: "q" }), null);
  assert.equal(pickProvider({ provider: "gemini", groqKey: "q" }), "groq", "falls through when the chosen key is missing");
  assert.equal(pickProvider({ provider: "" }), null);
});

test("multilingual answers; short explicit replies settle an AI 'unclear'", () => {
  const { guard, ruleInterpret } = require("../src/interpret");
  assert.equal(ruleInterpret("non").should_post, false);
  assert.equal(ruleInterpret("oui, publie").should_post, true);
  assert.equal(ruleInterpret("non merci").should_post, false);
  assert.equal(guard("non", { should_post: null, custom_note: "" }).should_post, false);
  assert.equal(guard("oui", { should_post: null, custom_note: "" }).should_post, true);
  assert.equal(guard("ok?", { should_post: null, custom_note: "" }).should_post, null, "questions stay unclear");
  assert.equal(guard("well honestly I do not know what to do here", { should_post: null, custom_note: "" }).should_post, null, "long hedged replies stay unclear");
});

test("a gsk_ key in GEMINI_API_KEY is routed to Groq", () => {
  const saved = { g: process.env.GEMINI_API_KEY, q: process.env.GROQ_API_KEY };
  process.env.GEMINI_API_KEY = "gsk_test_not_real";
  process.env.GROQ_API_KEY = ""; // set (empty) so dotenv can't load a real key from .env
  delete require.cache[require.resolve("../src/config")];
  const { config } = require("../src/config");
  assert.equal(config.ai.geminiKey, "");
  assert.equal(config.ai.groqKey, "gsk_test_not_real");
  process.env.GEMINI_API_KEY = saved.g ?? "";
  if (saved.q !== undefined) process.env.GROQ_API_KEY = saved.q;
  else delete process.env.GROQ_API_KEY;
  delete require.cache[require.resolve("../src/config")];
});

test("approving a held transfer closes its Instagram question", async () => {
  const { firewall, desk, posts } = setup();
  const med = await firewall.analyze(scenario("medium"));
  assert.equal(med.instagramPrompt.status, "ASKED");
  await firewall.handleOwnerCommand({ text: `APPROVE ${med.txId}`, source: "test" });
  assert.equal(med.instagramPrompt.status, "CLOSED");
  const crit = await firewall.analyze(scenario("critical"));
  const r = await desk.handleReply({ text: "yes", source: "telegram-inbox" });
  assert.equal(r.txId, crit.txId, "plain yes binds to the only open alert");
  assert.equal(posts.length, 1);
});

test("guard: questions are never yes/no; a yes with a negation is a conflict", () => {
  const { guard } = require("../src/interpret");
  assert.equal(guard("hmm, who sent this?", { should_post: false, custom_note: "" }).should_post, null);
  assert.equal(guard("can you post it?", { should_post: true, custom_note: "" }).should_post, true, "explicit 'post' in a question still counts");
  assert.equal(guard("yes but don't post yet", { should_post: true, custom_note: "" }).should_post, null);
  assert.equal(guard("no", { should_post: false, custom_note: "" }).should_post, false);
});

test("after a no, a later clear yes still publishes (changed mind)", async () => {
  const { firewall, desk, posts, groupMsgs } = setup();
  const tx = await firewall.analyze(scenario("critical"));
  await desk.handleReply({ text: "no", source: "telegram-inbox" });
  assert.equal(tx.instagramPrompt.status, "DECLINED");
  const r = await desk.handleReply({ text: "actually yes, post it", source: "telegram-inbox" });
  assert.equal(r.should_post, true);
  assert.equal(r.txId, tx.txId);
  assert.equal(posts.length, 1);
  assert.equal(tx.status, "PUBLISHED");
  assert.match(groupMsgs.at(-1), /posted on Instagram/);
  const stillNo = await desk.handleReply({ text: "no", txId: tx.txId, source: "telegram-inbox" });
  assert.equal(stillNo.duplicate, true);
});

test("shared Telegram group: replies meant for another instance are ignored silently", async () => {
  const { firewall, desk, groupMsgs, posts } = setup();
  const tx = await firewall.analyze(scenario("critical"));
  const before = groupMsgs.length;
  // Quotes a message this instance never posted (e.g. another PC's alert) → ignored, nothing posted.
  const other = await desk.handleReply({ text: "yes", quotedMessageId: "999999", source: "telegram-inbox" });
  assert.equal(other.ignored, true);
  assert.equal(groupMsgs.length, before);
  assert.equal(posts.length, 0);
  assert.equal(tx.instagramPrompt.status, "ASKED");
  // An id this instance doesn't know → silent on real Telegram traffic.
  const unknown = await desk.handleReply({ text: "yes tx_00000", source: "telegram-inbox" });
  assert.equal(unknown.ignored, true);
  assert.equal(groupMsgs.length, before);
});

test("shared Telegram group: quoting our own clarification binds to the right alert", async () => {
  const { firewall, desk, groupMsgs, posts } = setup();
  const tx = await firewall.analyze(scenario("critical"));
  await desk.handleReply({ text: "hmm?", source: "telegram-inbox" }); // bot asks again → our message
  const clarifyId = String(1000 + groupMsgs.length - 1); // fake group numbers messages sequentially
  const r = await desk.handleReply({ text: "yes", quotedMessageId: clarifyId, source: "telegram-inbox" });
  assert.equal(r.txId, tx.txId);
  assert.equal(posts.length, 1);
});

test("no open alert: silent for Telegram traffic, explained for the dashboard simulator", async () => {
  const { desk, groupMsgs } = setup();
  const tg = await desk.handleReply({ text: "hello everyone", source: "telegram-inbox" });
  assert.equal(tg.ignored, true);
  assert.equal(groupMsgs.length, 0);
  const sim = await desk.handleReply({ text: "yes", source: "simulated" });
  assert.equal(sim.code, "NO_OPEN_ALERT");
  assert.ok(sim.reply.length > 0);
});
