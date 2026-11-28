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
