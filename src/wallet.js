// Kasware (browser wallet) bridge — server side.
// KaspaGuard never signs and never sees keys. It only:
//   1. releases the exact outputs of a transfer the firewall allowed, and
//   2. verifies on-chain that what the wallet broadcast matches what was released.
const log = require("./log");

const SOMPI = 100_000_000;
const TXID_RE = /^[0-9a-f]{64}$/i;
const toSompi = (kas) => Math.round(Number(kas) * SOMPI);

/** Kasware network name expected for an address. */
const walletNetworkFor = (address) => (String(address).startsWith("kaspatest:") ? "kaspa_testnet_10" : "kaspa_mainnet");

/** On-chain marker: binds the broadcast transaction to the KaspaGuard decision. */
const payloadFor = (txId) => `kaspaguard:${txId}`;
const payloadHex = (txId) => Buffer.from(payloadFor(txId), "utf8").toString("hex");

function createWalletBridge({ store, kaspa, explorerTxUrl = "https://explorer.kaspa.org/txs/", verifyIntervalMs = 3000, verifyAttempts = 20 }) {
  /**
   * What the wallet is allowed to send. Only for transfers the firewall allowed
   * (ALLOW, SPLIT, or PENDING_2FA approved by the owner). Never for BLOCK/FROZEN.
   */
  function release(tx) {
    if (tx.status !== "ALLOWED") {
      const why = {
        AWAITING_OWNER: "Waiting for owner approval.",
        BLOCKED: "Blocked by KaspaGuard. This transfer will not be released.",
        FROZEN: "Frozen by the owner. This transfer will not be released.",
        BROADCAST: "Already sent.",
      }[tx.status] || `Not releasable in status ${tx.status}.`;
      return { ok: false, code: "NOT_RELEASABLE", status: tx.status, error: why };
    }
    const total = toSompi(tx.amountKas);
    const outputs =
      tx.split && tx.split.vaultAddress
        ? (() => {
            const toRecipient = toSompi(tx.split.recipientKas);
            return [
              { address: tx.toAddress, sompi: toRecipient, label: "recipient" },
              { address: tx.split.vaultAddress, sompi: total - toRecipient, label: "vault" },
            ];
          })()
        : [{ address: tx.toAddress, sompi: total, label: "recipient" }];
    return {
      ok: true,
      txId: tx.txId,
      from: tx.fromAddress,
      network: walletNetworkFor(tx.fromAddress),
      payload: payloadFor(tx.txId),
      outputs,
    };
  }

  /** Record the wallet's broadcast and verify it on-chain in the background. */
  function recordBroadcast(tx, txIds) {
    const r = release(tx);
    if (!r.ok) return r;
    const ids = Array.isArray(txIds) ? [...new Set(txIds.map((x) => String(x).toLowerCase()))] : [];
    if (!ids.length || ids.some((id) => !TXID_RE.test(id))) return { ok: false, code: "BAD_TXID", error: "txIds must be 64-character hex transaction ids" };
    if (ids.length !== r.outputs.length) return { ok: false, code: "OUTPUT_MISMATCH", error: `Expected ${r.outputs.length} transaction id(s)` };

    const mainnet = r.network === "kaspa_mainnet";
    store.transition(tx, "BROADCAST", "WALLET_BROADCAST", {
      onChain: {
        txIds: ids,
        network: r.network,
        reportedAt: new Date().toISOString(),
        verification: "pending",
        checks: [],
        explorerUrls: mainnet && explorerTxUrl ? ids.map((id) => explorerTxUrl + id) : [],
      },
    });
    log.info("wallet.broadcast.recorded", { txId: tx.txId, kaspaTxIds: ids, network: r.network });
    verify(tx, r, ids);
    return { ok: true, txId: tx.txId, status: tx.status, onChain: tx.onChain };
  }

  /** Each broadcast tx must exist, be accepted, pay the released output, and carry our payload. */
  async function verify(tx, r, ids) {
    for (let attempt = 0; attempt < verifyAttempts; attempt++) {
      const checks = [];
      for (let i = 0; i < ids.length; i++) {
        const out = r.outputs[i];
        const t = await kaspa.getTransaction(ids[i], r.from);
        if (!t.found) {
          checks.push({ kaspaTxId: ids[i], ok: false, pending: true, detail: t.error ? `lookup failed (${t.error})` : "not indexed yet" });
          continue;
        }
        const paid = t.outputs.filter((o) => o.address === out.address).reduce((s, o) => s + o.sompi, 0);
        const problems = [];
        if (!t.accepted) problems.push("not accepted yet");
        if (paid < out.sompi) problems.push(`pays ${paid / SOMPI} KAS to ${out.label}, expected ${out.sompi / SOMPI}`);
        if (t.payload.toLowerCase() !== payloadHex(tx.txId)) problems.push("payload does not match this KaspaGuard decision");
        checks.push({ kaspaTxId: ids[i], ok: problems.length === 0, pending: !t.accepted && problems.length === 1, detail: problems.join("; ") || "matches the released output" });
      }
      const allOk = checks.every((c) => c.ok);
      const anyPending = checks.some((c) => c.pending);
      const verification = allOk ? "verified" : anyPending ? "pending" : "mismatch";
      store.touch(tx, null, { onChain: { ...tx.onChain, verification, checks, checkedAt: new Date().toISOString() } });
      if (verification !== "pending") {
        store.touch(tx, verification === "verified" ? "ONCHAIN_VERIFIED" : "ONCHAIN_MISMATCH");
        log[verification === "verified" ? "info" : "warn"](`wallet.broadcast.${verification}`, { txId: tx.txId, checks });
        return;
      }
      await new Promise((res) => setTimeout(res, verifyIntervalMs));
    }
    store.touch(tx, "ONCHAIN_UNCONFIRMED", { onChain: { ...tx.onChain, verification: "unconfirmed" } });
  }

  return { release, recordBroadcast, walletNetworkFor, payloadFor };
}

module.exports = { createWalletBridge, walletNetworkFor, payloadFor, payloadHex, toSompi };
