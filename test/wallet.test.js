process.env.NODE_ENV = "test";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStore } = require("../src/state");
const { createFirewall } = require("../src/firewall");
const { createKaspaClient } = require("../src/kaspa");
const { createWalletBridge, payloadHex, walletNetworkFor } = require("../src/wallet");
const { SCENARIOS } = require("../src/fixtures");

const config = {
  risk: { highThresholdKas: 20, criticalThresholdKas: 100, drainWarnRatio: 0.5, drainHighRatio: 0.75, drainCriticalRatio: 0.9, limitedHistoryTx: 5, defaultSplitRatio: 0.3 },
  ai: { timeoutMs: 200 },
  zernio: { alertBannerUrl: "x" },
};
const scenario = (id) => ({ vaultAddress: "", network: "testnet", ...SCENARIOS.find((s) => s.id === id).input });
const TXID = (c) => c.repeat(64);

function setup(chain = {}) {
  const store = createStore();
  const base = createKaspaClient({ mainnetApi: "http://127.0.0.1:9", testnetApi: "http://127.0.0.1:9", timeoutMs: 50, useFixtures: true });
  const kaspa = { ...base, getTransaction: async (id) => chain[id] ?? { found: false } };
  const quiet = { name: "q", live: false, sendOwnerAlert: async () => ({ sent: false, simulated: true }), sendOwnerConfirmation: async () => ({ sent: false, simulated: true }) };
  const social = { name: "s", live: false, publishFraudAlert: async () => ({ postId: "p", url: null, status: "SIMULATED" }) };
  const firewall = createFirewall({ config, store, kaspa, riskModel: null, notifier: quiet, social });
  const wallet = createWalletBridge({ store, kaspa, verifyIntervalMs: 5, verifyAttempts: 3 });
  return { store, firewall, wallet };
}
const settle = () => new Promise((r) => setTimeout(r, 60));

test("network mapping for Kasware", () => {
  assert.equal(walletNetworkFor("kaspa:qr54v0692g4csc45z6phshyh2twy5dv73mylx5uqjtpphynvg70vksky9xffw"), "kaspa_mainnet");
  assert.equal(walletNetworkFor("kaspatest:qq"), "kaspa_testnet_10");
});

test("release: ALLOW yes, PENDING only after approval, BLOCK never", async () => {
  const { firewall, wallet } = setup();
  const safe = await firewall.analyze(scenario("safe"));
  const r = wallet.release(safe);
  assert.equal(r.ok, true);
  assert.deepEqual(r.outputs, [{ address: safe.toAddress, sompi: 10 * 1e8, label: "recipient" }]);
  assert.equal(r.payload, `kaspaguard:${safe.txId}`);
  assert.equal(r.network, "kaspa_testnet_10");

  const med = await firewall.analyze(scenario("medium"));
  assert.equal(wallet.release(med).ok, false);
  await firewall.handleOwnerCommand({ text: `APPROVE ${med.txId}`, source: "test" });
  assert.equal(wallet.release(med).ok, true);

  const crit = await firewall.analyze(scenario("critical"));
  const blocked = wallet.release(crit);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Blocked/);
});

test("release: SPLIT pays recipient and vault, summing exactly to the amount", async () => {
  const { firewall, wallet } = setup();
  const tx = await firewall.analyze(scenario("savings"));
  const r = wallet.release(tx);
  assert.equal(r.outputs.length, 2);
  assert.equal(r.outputs[0].address, tx.toAddress);
  assert.equal(r.outputs[1].address, tx.vaultAddress ?? tx.split.vaultAddress);
  assert.equal(r.outputs[0].sompi + r.outputs[1].sompi, 15 * 1e8);
  assert.equal(r.outputs[1].sompi, 3 * 1e8);
});

test("broadcast: rejects malformed ids, wrong count, and non-released transfers", async () => {
  const { firewall, wallet } = setup();
  const safe = await firewall.analyze(scenario("safe"));
  assert.equal(wallet.recordBroadcast(safe, ["nothex"]).code, "BAD_TXID");
  assert.equal(wallet.recordBroadcast(safe, [TXID("a"), TXID("b")]).code, "OUTPUT_MISMATCH");
  const crit = await firewall.analyze(scenario("critical"));
  assert.equal(wallet.recordBroadcast(crit, [TXID("a")]).code, "NOT_RELEASABLE");
  assert.equal(crit.status, "BLOCKED");
});

test("on-chain verification: matching tx verified; wrong amount or missing payload flagged", async () => {
  const good = TXID("a");
  const short = TXID("b");
  const nopayload = TXID("c");
  const chain = {};
  const { firewall, wallet, store } = setup(chain);

  const t1 = await firewall.analyze(scenario("safe"));
  chain[good] = { found: true, accepted: true, payload: payloadHex(t1.txId), outputs: [{ address: t1.toAddress, sompi: 10 * 1e8 }] };
  const r1 = wallet.recordBroadcast(t1, [good]);
  assert.equal(r1.ok, true);
  assert.equal(t1.status, "BROADCAST");
  await settle();
  assert.equal(t1.onChain.verification, "verified");
  assert.ok(t1.history.some((h) => h.event === "ONCHAIN_VERIFIED"));
  assert.equal(wallet.recordBroadcast(t1, [good]).code, "NOT_RELEASABLE", "can't report twice");

  const t2 = await firewall.analyze(scenario("safe"));
  chain[short] = { found: true, accepted: true, payload: payloadHex(t2.txId), outputs: [{ address: t2.toAddress, sompi: 1e8 }] };
  wallet.recordBroadcast(t2, [short]);
  await settle();
  assert.equal(t2.onChain.verification, "mismatch");
  assert.match(t2.onChain.checks[0].detail, /expected 10/);

  const t3 = await firewall.analyze(scenario("safe"));
  chain[nopayload] = { found: true, accepted: true, payload: "", outputs: [{ address: t3.toAddress, sompi: 10 * 1e8 }] };
  wallet.recordBroadcast(t3, [nopayload]);
  await settle();
  assert.equal(t3.onChain.verification, "mismatch");
  assert.match(t3.onChain.checks[0].detail, /payload/);
  assert.ok(store.get(t3.txId));
});
