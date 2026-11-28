// Kasware wallet integration (browser side). Uses helpers/state from app.js.
// Keys never leave Kasware: KaspaGuard only asks Kasware to send an ALLOWED transfer,
// and Kasware's own popup asks the owner to confirm and sign.
// API: https://docs.kasware.xyz/wallet/developer-documentation/kaspa
const SOMPI = 100_000_000;
const NET_LABEL = { kaspa_mainnet: "MAINNET · real KAS", kaspa_testnet_10: "TESTNET-10", kaspa_testnet_11: "TESTNET-11", kaspa_testnet_12: "TESTNET-12", kaspa_devnet: "DEVNET" };

const wallet = { provider: null, mock: false, address: null, network: null, balanceKas: null, connecting: false, sending: null, error: null, mockSent: {} };

// ── Provider ───────────────────────────────────────────────────────────────
/**
 * #mock-kasware: a clearly labeled fake provider for demos on machines without the extension.
 * It uses the demo TESTNET wallet and never broadcasts anything.
 */
function mockProvider() {
  const demo = async () =>
    state.scenarios[0]?.input.fromAddress || (await (await fetch("/api/demo/scenarios")).json()).scenarios[0]?.input.fromAddress;
  const hex = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  return {
    requestAccounts: async () => [await demo()],
    getAccounts: async () => [await demo()],
    getNetwork: async () => "kaspa_testnet_10",
    getBalance: async () => ({ confirmed: String(125 * SOMPI), unconfirmed: "0", total: String(125 * SOMPI) }),
    sendKaspa: (to, sompi) => new Promise((res) => setTimeout(() => res(JSON.stringify({ id: hex(), mock: true, to, sompi })), 700)),
    on() {},
  };
}

function detectProvider() {
  if (location.hash === "#mock-kasware") {
    wallet.mock = true;
    return mockProvider();
  }
  return window.kasware || null;
}

async function refreshWallet() {
  const p = wallet.provider;
  if (!p) return;
  try {
    const [accounts, network, bal] = await Promise.all([p.getAccounts(), p.getNetwork(), p.getBalance()]);
    wallet.address = accounts?.[0] || null;
    wallet.network = network || null;
    wallet.balanceKas = bal && bal.total !== undefined ? Number(bal.total) / SOMPI : null;
  } catch (e) {
    wallet.error = `Kasware: ${e.message || e}`;
  }
  renderWalletPanels();
}

async function connectWallet() {
  wallet.provider = wallet.provider || detectProvider();
  if (!wallet.provider) {
    wallet.error = "Kasware is not installed in this browser. Install it from kasware.xyz, or open this page with #mock-kasware for a demo.";
    return renderWalletPanels();
  }
  wallet.connecting = true;
  wallet.error = null;
  renderWalletPanels();
  try {
    await wallet.provider.requestAccounts(); // Kasware asks the user to approve the connection
    wallet.provider.on?.("accountsChanged", refreshWallet);
    wallet.provider.on?.("networkChanged", refreshWallet);
    wallet.provider.on?.("balanceChanged", refreshWallet);
    await refreshWallet();
  } catch (e) {
    wallet.error = `Connection refused: ${e.message || e}`;
  } finally {
    wallet.connecting = false;
    renderWalletPanels();
  }
}

function useWalletInForm() {
  const f = $("#form");
  f.fromAddress.value = wallet.address;
  if (f.toAddress.value === f.fromAddress.value) f.toAddress.value = "";
  $("#customDetails").open = true;
  f.toAddress.focus();
}

// ── Sending (only what the server released) ───────────────────────────────
async function signAndSend(txId) {
  wallet.sending = txId;
  wallet.error = null;
  renderWalletPanels();
  try {
    const rel = await (await fetch(`/api/txs/${txId}/release`)).json();
    if (!rel.ok) throw new Error(rel.error || "Not released");
    if (rel.from !== wallet.address) throw new Error("The connected Kasware account is not the sending address of this transfer.");
    const net = await wallet.provider.getNetwork();
    if (net !== rel.network) throw new Error(`Switch Kasware to ${NET_LABEL[rel.network] || rel.network} first (it is on ${NET_LABEL[net] || net}).`);

    const ids = [];
    for (const out of rel.outputs) {
      // Kasware shows its own confirmation popup for each output and signs it.
      const raw = await wallet.provider.sendKaspa(out.address, out.sompi, { payload: rel.payload });
      const id = typeof raw === "string" ? JSON.parse(raw).id : raw?.id;
      if (!/^[0-9a-f]{64}$/i.test(id || "")) throw new Error("Kasware did not return a transaction id");
      ids.push(id);
    }
    if (wallet.mock) {
      wallet.mockSent[txId] = ids; // mock: nothing was broadcast, so nothing is reported
    } else {
      const r = await (await fetch(`/api/txs/${txId}/broadcast`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txIds: ids }) })).json();
      if (!r.ok) throw new Error(r.error || "Could not record the broadcast");
    }
    if (typeof profileCache !== "undefined") profileCache.delete(wallet.address);
    await refreshWallet();
    await refresh(true);
  } catch (e) {
    wallet.error = String(e.message || e).slice(0, 300);
  } finally {
    wallet.sending = null;
    renderWalletPanels();
  }
}

// ── Rendering ─────────────────────────────────────────────────────────────
function renderWalletCard() {
  const badge = $("#walletNet");
  const body = $("#walletBody");
  if (!wallet.address) {
    badge.textContent = "";
    badge.className = "net-badge";
    body.innerHTML = `
      <p class="wallet-note" style="margin-top:0">Connect your Kasware browser wallet to analyze transfers against your real balance and send the ones KaspaGuard allows. Your keys stay in Kasware.</p>
      <div class="wallet-btns"><button class="btn primary small" id="connectBtn" ${wallet.connecting ? "disabled" : ""}>${wallet.connecting ? "Waiting for Kasware…" : "Connect Kasware"}</button></div>
      ${wallet.error ? `<p class="wallet-error">${esc(wallet.error)}</p>` : ""}`;
    $("#connectBtn").onclick = connectWallet;
    return;
  }
  const mainnet = wallet.network === "kaspa_mainnet";
  badge.textContent = wallet.mock ? "MOCK WALLET" : NET_LABEL[wallet.network] || wallet.network || "?";
  badge.className = `net-badge ${wallet.mock ? "mock" : mainnet ? "mainnet" : "testnet"}`;
  body.innerHTML = `
    <div class="wallet-addr">${esc(wallet.address)}</div>
    <div class="wallet-bal">${wallet.balanceKas == null ? "—" : `${wallet.balanceKas.toLocaleString("en-US", { maximumFractionDigits: 8 })} KAS`}</div>
    ${wallet.mock ? `<p class="wallet-note warn">Mock wallet for demos: nothing is signed or broadcast.</p>` : mainnet ? `<p class="wallet-note warn">Mainnet: transfers sent from here move real KAS.</p>` : `<p class="wallet-note">Testnet wallet: test KAS only.</p>`}
    <div class="wallet-btns"><button class="btn primary small" id="useWalletBtn">Send with KaspaGuard</button><button class="btn small" id="walletRefreshBtn">Refresh</button></div>
    ${wallet.error ? `<p class="wallet-error">${esc(wallet.error)}</p>` : ""}
    <div id="acctBox"></div>`;
  $("#useWalletBtn").onclick = useWalletInForm;
  $("#walletRefreshBtn").onclick = refreshWallet;
  $("#customSummary").textContent = "Send with KaspaGuard";
}

function renderWalletAction() {
  const box = $("#walletAction");
  const t = selected();
  if (!t || !wallet.address || t.fromAddress !== wallet.address) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const fmt = (n) => `${Number(n).toLocaleString("en-US", { maximumFractionDigits: 8 })} KAS`;
  const outputs = t.split
    ? `<ul><li>${fmt(t.split.recipientKas)} → recipient</li><li>${fmt(t.split.vaultKas)} → your vault</li></ul>`
    : `<ul><li>${fmt(t.amountKas)} → ${esc(short(t.toAddress))}</li></ul>`;
  const mockIds = wallet.mockSent[t.txId];
  const err = wallet.error && wallet.sending === null ? `<p class="wallet-error">${esc(wallet.error)}</p>` : "";

  if (t.status === "BROADCAST" || mockIds) {
    const oc = t.on_chain || {};
    const ids = mockIds || oc.txIds || [];
    const v = mockIds ? "mock (not broadcast)" : oc.verification;
    const label = { verified: "✓ verified on-chain: recipient, amount and KaspaGuard payload match", pending: "checking on-chain…", mismatch: "⚠ on-chain transaction does NOT match the released transfer", unconfirmed: "not confirmed yet" }[v] || v;
    box.className = "wallet-action sent";
    box.innerHTML = `<h3>Sent from your wallet</h3>
      <ul>${ids.map((id, i) => `<li class="mono">${oc.explorerUrls?.[i] ? `<a href="${esc(oc.explorerUrls[i])}" target="_blank" rel="noreferrer">${esc(id.slice(0, 16))}… ↗</a>` : esc(id.slice(0, 16)) + "…"}</li>`).join("")}</ul>
      <p>${esc(label)}</p>${(oc.checks || []).filter((c) => !c.ok && !c.pending).map((c) => `<p class="wallet-error">${esc(c.detail)}</p>`).join("")}`;
    return;
  }
  if (t.status === "ALLOWED") {
    const busy = wallet.sending === t.txId;
    box.className = "wallet-action ready";
    box.innerHTML = `<h3>Released by KaspaGuard</h3><p>Kasware will ask you to confirm:</p>${outputs}
      <button class="btn primary" id="sendBtn" ${busy ? "disabled" : ""}>${busy ? "Confirm in the Kasware popup…" : "Sign & send in Kasware"}</button>${err}`;
    $("#sendBtn").onclick = () => signAndSend(t.txId);
    return;
  }
  if (t.status === "AWAITING_OWNER") {
    box.className = "wallet-action wait";
    box.innerHTML = `<h3>Held for your approval</h3><p>Approve it in Telegram (reply <b>APPROVE ${esc(t.txId)}</b>) or with the APPROVE button. The send button unlocks after approval.</p>${outputs}`;
    return;
  }
  box.className = "wallet-action locked";
  box.innerHTML = `<h3>Not released</h3><p>${t.status === "FROZEN" ? "You froze this transfer." : "KaspaGuard blocked this transfer."} It cannot be sent through KaspaGuard.</p>`;
}

function renderWalletPanels() {
  renderWalletCard();
  renderWalletAction();
  if (typeof renderAccountAnalysis === "function") renderAccountAnalysis();
}

// Re-connect silently if the site was already approved in Kasware (no popup on page load).
(async function initWallet() {
  const p = detectProvider();
  if (!p) return renderWalletPanels();
  try {
    // Real Kasware: getAccounts() only returns accounts already approved for this site (no popup).
    // Mock: connects immediately (nothing real is exposed).
    const accounts = await p.getAccounts();
    if (accounts?.length) {
      wallet.provider = p;
      p.on?.("accountsChanged", refreshWallet);
      p.on?.("networkChanged", refreshWallet);
      p.on?.("balanceChanged", refreshWallet);
      await refreshWallet();
      return;
    }
  } catch {}
  wallet.provider = p;
  renderWalletPanels();
})();
