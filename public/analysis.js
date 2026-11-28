// Address analysis UI: recipient fraud check (%) + account analysis of the connected wallet.
// Uses helpers/state from app.js and wallet.js. The % is a heuristic estimate from on-chain
// behaviour (see src/profile.js), shown with every signal that produced it.
const LEVEL_COLOR = { low: "var(--allow)", moderate: "var(--twofa)", elevated: "#fb923c", high: "var(--block)" };
const LEVEL_TEXT = { low: "Low risk", moderate: "Moderate risk", elevated: "Elevated risk", high: "High risk" };
const profileCache = new Map(); // address -> { at, data }

async function getProfile(address, maxAgeMs = 30_000) {
  const hit = profileCache.get(address);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.data;
  const res = await fetch(`/api/address/${encodeURIComponent(address)}/profile`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "analysis failed");
  profileCache.set(address, { at: Date.now(), data });
  return data;
}

const kasFmt = (n) => (n == null ? "—" : `${Number(n).toLocaleString("en-US", { maximumFractionDigits: 4 })} KAS`);
const ago = (ms) => {
  if (!ms) return "—";
  const d = (Date.now() - ms) / 86_400_000;
  return d < 1 / 24 ? `${Math.max(1, Math.round(d * 1440))} min ago` : d < 1 ? `${Math.round(d * 24)} h ago` : `${Math.floor(d)} days ago`;
};

function fraudPanelHtml(p, title) {
  const f = p.fraud;
  const color = LEVEL_COLOR[f.level];
  const basis =
    p.source === "demo-fixture"
      ? "demo fixture data"
      : `${p.analyzed} of ${p.txCount ?? "?"} transactions analyzed${p.ageIsLowerBound ? " (most recent)" : ""}`;
  const signals = [
    ...f.signals.map((s) => `<li class="r">${esc(s.text)}</li>`),
    ...f.trust.map((s) => `<li class="t">${esc(s.text)}</li>`),
  ];
  return `
    <div class="fraud-head"><b>${esc(title)}</b><span>${esc(basis)} · confidence ${esc(f.confidence)}</span></div>
    <div class="fraud-main">
      <div class="fraud-pct" style="color:${color}">${f.score}%<small style="color:${color}">${LEVEL_TEXT[f.level]}</small></div>
      <div><div class="fraud-meter"><i style="left:${f.score}%"></i></div><div class="fraud-meter-legend"><span>0% legit</span><span>50%</span><span>100% fraud-like</span></div></div>
    </div>
    <ul class="sig">${signals.length ? signals.join("") : `<li class="n">No risk indicators in its on-chain behaviour</li>`}</ul>
    <p class="fraud-foot">Estimated likelihood that this address behaves like a fraud/drainer wallet, from on-chain patterns only. An indicator, not proof.${f.score >= 70 ? " Transfers to it are held for your approval." : ""}</p>`;
}

// ── Recipient check on the selected transaction ────────────────────────────
function renderRecipientCheck() {
  const box = $("#recipientCheck");
  const t = selected();
  const p = t?.recipient_profile;
  if (!p) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.innerHTML = fraudPanelHtml(p, "Recipient fraud check");
}

// ── Live check while typing the recipient ─────────────────────────────────
let toTimer = null;
let toSeq = 0;
function onToAddressInput() {
  const input = $("#form").toAddress;
  const box = $("#toCheck");
  clearTimeout(toTimer);
  const addr = input.value.trim();
  if (!/^kaspa(test)?:[a-z0-9]{61,63}$/.test(addr)) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.innerHTML = `<span class="muted">Checking this recipient on-chain…</span>`;
  const seq = ++toSeq;
  toTimer = setTimeout(async () => {
    try {
      const p = await getProfile(addr);
      if (seq !== toSeq) return;
      const color = LEVEL_COLOR[p.fraud.level];
      const top = p.fraud.signals[0]?.text || p.fraud.trust[0]?.text || "No risk indicators";
      box.innerHTML = `Recipient fraud estimate <b style="color:${color}">${p.fraud.score}%</b> · ${LEVEL_TEXT[p.fraud.level]} · ${p.txCount ?? "?"} txs<br><span class="muted">${esc(top)}</span>`;
    } catch (e) {
      if (seq === toSeq) box.innerHTML = `<span class="muted">Couldn't check this address: ${esc(e.message)}</span>`;
    }
  }, 450);
}
$("#form").toAddress.addEventListener("input", onToAddressInput);

// ── Account analysis of the connected wallet ─────────────────────────────
let acctLoading = null;
async function renderAccountAnalysis() {
  const host = $("#acctBox");
  if (!host || !wallet.address) return;
  const addr = wallet.address;
  const cached = profileCache.get(addr)?.data;
  if (cached) host.innerHTML = accountHtml(cached);
  else host.innerHTML = `<p class="wallet-note">Analyzing your account on-chain…</p>`;
  if (acctLoading === addr) return;
  acctLoading = addr;
  try {
    const p = await getProfile(addr, 20_000);
    if (wallet.address === addr && $("#acctBox")) $("#acctBox").innerHTML = accountHtml(p);
  } catch (e) {
    if ($("#acctBox")) $("#acctBox").innerHTML = `<p class="wallet-error">Account analysis failed: ${esc(e.message)}</p>`;
  } finally {
    acctLoading = null;
  }
}

function accountHtml(p) {
  const mainnet = p.network === "mainnet";
  const rows = (p.transactions || [])
    .map((tx) => {
      const arrow = tx.direction === "in" ? "↓" : tx.direction === "out" ? "↑" : "↻";
      const cp = tx.counterparties[0] || "(self)";
      const link = mainnet ? `<a href="https://explorer.kaspa.org/txs/${esc(tx.txId)}" target="_blank" rel="noreferrer" title="${esc(cp)}">${esc(short(cp))}</a>` : `<span class="cp" title="${esc(cp)}">${esc(short(cp))}</span>`;
      return `<li><span class="muted">${tx.time ? new Date(tx.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false }) : "—"}</span><span class="${tx.direction}">${arrow}</span>${link}<b class="${tx.direction}">${tx.direction === "out" ? "−" : tx.direction === "in" ? "+" : ""}${kasFmt(tx.amountKas)}</b></li>`;
    })
    .join("");
  return `
    <details class="acct" open>
      <summary>Account analysis</summary>
      <dl class="acct-grid">
        <div><dt>Transactions</dt><dd>${p.txCount ?? "—"}</dd></div>
        <div><dt>Counterparties</dt><dd>${p.uniqueCounterparties ?? "—"}</dd></div>
        <div><dt>Received</dt><dd>${kasFmt(p.totalIn)}</dd></div>
        <div><dt>Sent</dt><dd>${kasFmt(p.totalOut)}</dd></div>
        <div><dt>First activity</dt><dd>${ago(p.firstSeen)}${p.ageIsLowerBound ? "+" : ""}</dd></div>
        <div><dt>Last activity</dt><dd>${ago(p.lastSeen)}</dd></div>
      </dl>
      ${rows ? `<ul class="acct-txs">${rows}</ul>` : `<p class="wallet-note">${p.source === "demo-fixture" ? "Demo fixture account: no transaction list (connect a real Kasware wallet for live history)." : "No transactions yet."}</p>`}
      <p class="wallet-note">On-chain view: ${p.fraud.score}% fraud-pattern score for this account (${LEVEL_TEXT[p.fraud.level].toLowerCase()}, ${esc(p.fraud.signals[0]?.text || "no risk indicators")}).</p>
    </details>`;
}

function renderAnalysisPanels() {
  renderRecipientCheck();
  renderAccountAnalysis();
}
