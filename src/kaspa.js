// Kaspa data layer (kaspa-rest-server). Never throws: failures become "unverified" context.
const log = require("./log");
const { FIXTURES } = require("./fixtures");

const SOMPI = 1e8;

function createKaspaClient({ mainnetApi, testnetApi, timeoutMs, useFixtures, fetchImpl = fetch }) {
  const apiFor = (addr) => (addr.startsWith("kaspatest:") ? testnetApi : mainnetApi);

  async function get(addr, path) {
    const url = `${apiFor(addr)}/addresses/${encodeURIComponent(addr)}/${path}`;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false, status: res.status };
      return { ok: true, body: await res.json() };
    } catch (e) {
      return { ok: false, status: 0, error: e.name === "TimeoutError" ? "timeout" : "network error" };
    }
  }
  const why = (r) => (r.status ? `HTTP ${r.status}` : r.error);

  async function getSender(address) {
    const fx = useFixtures && FIXTURES[address];
    if (fx) return { address, balanceKas: fx.balanceKas, verified: true, source: "demo-fixture", label: fx.label };
    const r = await get(address, "balance");
    log.info(r.ok ? "kaspa.lookup.ok" : "kaspa.lookup.failed", { what: "sender.balance", address, reason: r.ok ? undefined : why(r) });
    return {
      address,
      balanceKas: r.ok ? Number(r.body.balance ?? 0) / SOMPI : null,
      verified: r.ok,
      source: r.ok ? "kaspa-api" : `unavailable (${why(r)})`,
    };
  }

  async function getRecipient(address) {
    const fx = useFixtures && FIXTURES[address];
    if (fx) return { address, balanceKas: fx.balanceKas, txCount: fx.txCount, isNewAddress: fx.txCount === 0, verified: true, source: "demo-fixture", label: fx.label };
    const [bal, cnt] = await Promise.all([get(address, "balance"), get(address, "transactions-count")]);
    log.info(cnt.ok ? "kaspa.lookup.ok" : "kaspa.lookup.failed", { what: "recipient.history", address, reason: cnt.ok ? undefined : why(cnt) });
    const txCount = cnt.ok ? Number(cnt.body.total ?? 0) : null;
    return {
      address,
      balanceKas: bal.ok ? Number(bal.body.balance ?? 0) / SOMPI : null,
      txCount,
      // Unverifiable history is treated like a new address: the protective default.
      isNewAddress: txCount === null || txCount === 0,
      verified: cnt.ok,
      source: cnt.ok ? "kaspa-api" : `unavailable (${why(cnt)})`,
    };
  }

  return { getSender, getRecipient };
}

module.exports = { createKaspaClient };
