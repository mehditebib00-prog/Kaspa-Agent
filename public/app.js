// KaspaGuard dashboard — talks only to this server's own API.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a, n = 10) => (a && a.length > n * 2 + 1 ? `${a.slice(0, n + 6)}…${a.slice(-n / 2 - 1)}` : a || "—");
const kas = (n) => (n == null ? "unknown" : `${Number(n).toLocaleString(undefined, { maximumFractionDigits: 2 })} KAS`);
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour12: false });

const COLORS = { ALLOW: "var(--allow)", SPLIT: "var(--split)", PENDING_2FA: "var(--twofa)", BLOCK: "var(--block)" };
const LABEL = { ALLOW: "ALLOW", SPLIT: "SPLIT", PENDING_2FA: "PENDING 2FA", BLOCK: "BLOCK" };
const ICON = { ALLOW: "✓", SPLIT: "⇄", PENDING_2FA: "🔐", BLOCK: "⛔" };

// Real mainnet addresses: a public, well-funded wallet and an active counterparty (959 txs).
const WALLET = "kaspa:precqv0krj3r6uyyfa36ga7s0u9jct0v4wg8ctsfde2gkrsgwgw8jgxfzfc98";
const MERCHANT = "kaspa:qr54v0692g4csc45z6phshyh2twy5dv73mylx5uqjtpphynvg70vksky9xffw";
const VAULT = "kaspa:qpafxdz9nf0jqt7vxl49y4e0thvw9yp0nt7ktt09cr7rhefe084qq3jcnq8xp";
// Never seen on-chain: what a drainer's fresh address looks like to the firewall.
const FRESH = "kaspa:qzdra7nerxq8w4ur23clxd5mzfsh79vn6pg0kaytjeq8w4ur23clxd5mzfsh7";

const PRESETS = [
  { name: "Known merchant", hint: "Small payment, long history", color: "var(--allow)", v: { toAddress: MERCHANT, amountKas: 15, rule: "Require my approval for anything over 100 KAS" } },
  { name: "Savings split", hint: "Rule asks to save 20%", color: "var(--split)", v: { toAddress: MERCHANT, amountKas: 30, rule: "Block anything over 100 KAS and save 20% of every payment to my vault" } },
  { name: "Over my limit", hint: "Needs owner 2FA", color: "var(--twofa)", v: { toAddress: FRESH, amountKas: 80, rule: "Require my approval for anything over 50 KAS" } },
  { name: "Drainer attack", hint: "Huge transfer to a fresh address", color: "var(--block)", v: { toAddress: FRESH, amountKas: 900000, rule: "Block anything over 100 KAS" } },
];

const state = { selected: null, txs: [], health: null, confirmPublish: null, busy: false };

// ── Presets + form ─────────────────────────────────────────────────────────
function fillForm(v) {
  const f = $("#form");
  f.fromAddress.value = WALLET;
  f.vaultAddress.value = VAULT;
  for (const [k, val] of Object.entries(v)) f[k].value = val;
}

$("#presets").innerHTML = PRESETS.map(
  (p, i) => `<button type="button" class="preset" data-i="${i}" style="--pc:${p.color}"><b><i></i>${esc(p.name)}</b><span>${esc(p.hint)}</span></button>`,
).join("");
$("#presets").addEventListener("click", (e) => {
  const b = e.target.closest(".preset");
  if (!b) return;
  fillForm(PRESETS[b.dataset.i].v);
  analyze();
});
fillForm(PRESETS[0].v);

$("#form").addEventListener("submit", (e) => {
  e.preventDefault();
  analyze();
});

async function analyze() {
  if (state.busy) return;
  const f = $("#form");
  const body = {
    fromAddress: f.fromAddress.value.trim(),
    toAddress: f.toAddress.value.trim(),
    amountKas: Number(f.amountKas.value),
    rule: f.rule.value.trim(),
    vaultAddress: f.vaultAddress.value.trim(),
  };
  state.busy = true;
  const btn = $("#analyzeBtn");
  btn.disabled = true;
  btn.innerHTML = "<span>Scanning on-chain…</span>";
  renderScanning();
  try {
    const res = await fetch("/api/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Analysis failed");
    state.selected = data.txId;
    state.confirmPublish = null;
    await refresh();
  } catch (err) {
    $("#verdict").className = "verdict empty";
    $("#verdict").innerHTML = `<p style="color:var(--block)">${esc(err.message)}</p>`;
  } finally {
    state.busy = false;
    btn.disabled = false;
    btn.innerHTML = "<span>Run firewall</span>";
  }
}

// ── Owner actions (simulated reply → same webhook handler Zernio uses) ─────
async function ownerReply(txId, reply) {
  if (reply === "PUBLISH" && state.confirmPublish !== txId) {
    state.confirmPublish = txId; // first tap arms it: publishing is public
    renderPhone();
    return;
  }
  state.confirmPublish = null;
  const res = await fetch("/api/webhooks/zernio", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ txId, reply }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && data.error) alertInChat(data.error);
  await refresh();
}

let chatNotice = null;
function alertInChat(msg) {
  chatNotice = msg;
  renderPhone();
}

// ── Rendering ──────────────────────────────────────────────────────────────
function renderScanning() {
  $("#verdict").className = "verdict";
  $("#verdictTx").textContent = "";
  $("#verdict").innerHTML = `<div class="pipeline">${["Kaspa lookup", "Signals", "AI / rules", "Safety floor", "Verdict"]
    .map((s, i) => `<span style="animation-delay:${i * 0.25}s">${s}</span>`)
    .join("")}</div><p class="muted center">Reading balances and history from the Kaspa network…</p>`;
}

function gauge(score, color) {
  const r = 62;
  const c = 2 * Math.PI * r;
  return `<div class="gauge">
    <svg viewBox="0 0 150 150"><circle class="track" cx="75" cy="75" r="${r}" fill="none" stroke-width="12"/>
    <circle class="bar" cx="75" cy="75" r="${r}" fill="none" stroke="${color}" stroke-width="12" stroke-linecap="round"
      stroke-dasharray="${c}" stroke-dashoffset="${c}" data-target="${c * (1 - score / 100)}"/></svg>
    <div class="val"><div><b style="color:${color}">${score}</b><span>RISK / 100</span></div></div></div>`;
}

function renderVerdict() {
  const t = state.txs.find((x) => x.txId === state.selected);
  if (!t) return;
  const color = COLORS[t.decision];
  const ctx = t.onChainContext || {};
  const s = ctx.sender || {};
  const r = ctx.recipient || {};
  const flags = ctx.flags || {};
  const drain = ctx.drainRatio == null ? "unknown" : `${(ctx.drainRatio * 100).toFixed(ctx.drainRatio < 0.01 ? 3 : 1)}%`;
  const changed = t.decision !== t.original_decision;
  const engineLabel = { rules: "Deterministic rules engine", "rules-fallback": "Rules fallback (AI unavailable)", gemini: "Gemini", anthropic: "Claude" }[t.engine] || t.engine;

  $("#verdictTx").textContent = t.txId;
  const v = $("#verdict");
  v.className = "verdict";
  v.innerHTML = `
    <div class="verdict-top">
      ${gauge(t.risk_score, COLORS[t.original_decision])}
      <div>
        <div class="decision" style="color:${color};border-color:${color};background:color-mix(in oklab, ${color} 12%, transparent)">${ICON[t.decision]} ${LABEL[t.decision]}</div>
        <p class="reason">${esc(t.reason)}</p>
        <div class="engine">${esc(engineLabel)} · ${esc(kas(t.amountKas))} → <span class="mono">${esc(short(t.toAddress, 8))}</span></div>
        ${changed ? `<div class="override">Owner changed this from <b>${LABEL[t.original_decision]}</b> to <b>${LABEL[t.decision]}</b> from their phone.</div>` : ""}
        ${t.safety_floor_applied ? `<div class="override">Safety floor applied: your rule's limit overrode a softer AI verdict.</div>` : ""}
      </div>
    </div>
    <div class="pipeline">
      ${["Kaspa lookup", "Signals", engineLabel.split(" ")[0] === "Deterministic" ? "Rules" : "AI", "Safety floor"].map((x) => `<span class="done">✓ ${x}</span>`).join("")}
      <span class="hit" style="background:${COLORS[t.original_decision]}">${LABEL[t.original_decision]}</span>
    </div>
    ${t.split ? `<div class="split">
        <div class="split-bar"><div style="width:${(1 - t.split_ratio) * 100}%;background:var(--allow)"></div><div style="width:${t.split_ratio * 100}%;background:var(--split)"></div></div>
        <div class="split-legend"><span>Recipient <b class="mono">${kas(t.split.recipientKas)}</b></span><span>Vault <b class="mono">${kas(t.split.vaultKas)}</b> (${Math.round(t.split_ratio * 100)}%)</span></div>
      </div>` : ""}
    <dl class="ctx">
      <div><dt>Sender balance</dt><dd>${esc(kas(s.balanceKas))}</dd></div>
      <div><dt>Share of wallet</dt><dd class="${flags.drainsOverHalf ? "flag-on" : ""}">${esc(drain)}</dd></div>
      <div><dt>Recipient history</dt><dd class="${r.isNewAddress ? "flag-on" : ""}">${r.isNewAddress ? "New · 0 tx" : `${Number(r.txCount).toLocaleString()} tx`}</dd></div>
      <div><dt>Your limit</dt><dd class="${flags.thresholdExceeded ? "flag-on" : ""}">${esc(kas(ctx.thresholdKas))}</dd></div>
    </dl>
    <div class="flags">
      ${[
        ["Over your limit", flags.thresholdExceeded],
        ["Drains >50%", flags.drainsOverHalf],
        ["Exceeds balance", flags.exceedsBalance],
        ["New address, large transfer", flags.newRecipientLargeTransfer],
      ].map(([l, on]) => `<span class="flag ${on ? "on" : ""}">${on ? "⚠ " : ""}${l}</span>`).join("")}
    </div>`;
  requestAnimationFrame(() => {
    const bar = v.querySelector(".bar");
    if (bar) bar.style.strokeDashoffset = bar.dataset.target;
  });
  if (t.original_decision === "BLOCK" && !v.dataset.flashed?.includes(t.txId)) {
    $("#verdictCard").classList.remove("flash-block");
    void $("#verdictCard").offsetWidth;
    $("#verdictCard").classList.add("flash-block");
    v.dataset.flashed = (v.dataset.flashed || "") + t.txId;
  }
}

function renderPhone() {
  const t = state.txs.find((x) => x.txId === state.selected);
  const chat = $("#chat");
  const h = state.health;
  const connected = h?.messaging?.accountConfigured && (h?.messaging?.ownerConfigured || h?.messaging?.ownerConversationKnown);
  $("#channelLabel").textContent = connected ? `Live via ${h.messaging.platform}` : `${h?.messaging?.platform === "whatsapp" ? "Telegram / WhatsApp" : h?.messaging?.platform ?? "Messaging"} not connected · simulated`;
  $("#phoneSub").textContent = connected ? "security alerts · live" : "security alerts · demo simulation";

  if (!t || (t.original_decision !== "PENDING_2FA" && t.original_decision !== "BLOCK")) {
    chat.innerHTML = t
      ? `<div class="bubble sys">${LABEL[t.decision]}: no owner action needed for ${t.txId}</div>`
      : `<p class="chat-empty">Alerts for PENDING 2FA and BLOCK decisions arrive here.</p>`;
    $("#ig").hidden = true;
    return;
  }

  const alertText = `🚨 KaspaGuard Alert [${t.txId}]: Attempt to send ${t.amountKas} KAS to ${t.toAddress}. Risk: ${t.risk_score}/100. Reason: ${t.reason.replace(/.$/, "")}. Reply APPROVE to unlock, FREEZE to lock, or PUBLISH to warn the community on Instagram.`;
  const ev = (name) => t.history.find((x) => x.event.startsWith(name));
  const approved = ev("OWNER_APPROVED");
  const frozen = ev("OWNER_FROZE");
  const published = ev("INSTAGRAM_PUBLISH_STARTED");
  const resolved = Boolean(approved);
  const armed = state.confirmPublish === t.txId;

  let html = `<div class="bubble in">${esc(alertText)}
      <div class="actions">
        <button data-r="APPROVE" ${resolved ? "disabled" : ""}>✅ APPROVE</button>
        <button data-r="FREEZE" ${frozen || resolved ? "disabled" : ""}>🧊 FREEZE</button>
        <button data-r="PUBLISH" class="${armed ? "confirm" : ""}" ${published ? "disabled" : ""}>${armed ? "Tap again: post publicly to Instagram" : "📢 PUBLISH"}</button>
      </div>
      <span class="meta">${time(t.created_at)} · ${t.whatsapp_sent ? "delivered" : "simulated (not sent)"}</span></div>`;
  for (const x of t.history) {
    if (x.event.startsWith("OWNER_APPROVED")) html += out("APPROVE", x.at) + inn(`✅ [${t.txId}] Approved. Transfer of ${t.amountKas} KAS is unlocked.`, x.at);
    if (x.event.startsWith("OWNER_FROZE")) html += out("FREEZE", x.at) + inn(`🧊 [${t.txId}] Frozen. The transfer is blocked.`, x.at);
    if (x.event === "INSTAGRAM_PUBLISH_STARTED") html += out("PUBLISH", x.at);
    if (x.event === "INSTAGRAM_POST_CREATED" || x.event === "INSTAGRAM_URL_RESOLVED") html += inn(t.instagram_url ? `✅ Fraud alert published to Instagram!\n${t.instagram_url}` : "✅ Fraud alert published to Instagram! (link arriving shortly)", x.at);
    if (x.event === "INSTAGRAM_FAILED") html += inn(`⚠️ Instagram publish failed: ${t.instagram_status}`, x.at);
  }
  if (chatNotice) html += `<div class="bubble sys">${esc(chatNotice)}</div>`;
  chat.innerHTML = html;
  chat.scrollTop = chat.scrollHeight;
  chat.querySelectorAll("button[data-r]").forEach((b) => b.addEventListener("click", () => ownerReply(t.txId, b.dataset.r)));

  const ig = $("#ig");
  ig.hidden = !published;
  if (published) {
    const src = `/api/alert-card/${t.txId}.svg`;
    if ($("#igCard").getAttribute("src") !== src) $("#igCard").src = src;
    $("#igStatus").textContent = t.instagram_status || "publishing";
    const a = $("#igLink");
    a.hidden = !t.instagram_url;
    if (t.instagram_url) a.href = t.instagram_url;
  }
}
const out = (text, at) => `<div class="bubble out">${esc(text)}<span class="meta">${time(at)}</span></div>`;
const inn = (text, at) => `<div class="bubble in">${esc(text).replace(/\n/g, "<br>")}<span class="meta">${time(at)}</span></div>`;

function renderLog() {
  const rows = state.txs;
  $("#logCount").textContent = rows.length ? `${rows.length} transfer${rows.length > 1 ? "s" : ""} analyzed` : "";
  if (!rows.length) return;
  $("#log").innerHTML = rows
    .map((t) => {
      const c = COLORS[t.decision];
      const owner = t.history.some((x) => x.event.startsWith("OWNER_APPROVED")) ? "Approved" : t.history.some((x) => x.event.startsWith("OWNER_FROZE")) ? "Frozen" : t.original_decision === "PENDING_2FA" || t.original_decision === "BLOCK" ? "Awaiting" : "—";
      const ig = t.instagram_url ? `<a href="${esc(t.instagram_url)}" target="_blank" rel="noreferrer">Post ↗</a>` : esc(t.instagram_status || "—");
      return `<tr data-tx="${t.txId}" class="${t.txId === state.selected ? "sel" : ""}">
        <td class="muted mono">${time(t.created_at)}</td><td class="mono">${t.txId}</td><td class="mono">${esc(kas(t.amountKas))}</td>
        <td class="mono">${esc(short(t.toAddress, 6))}</td><td class="mono">${t.risk_score}</td>
        <td><span class="pill" style="color:${c};border-color:${c}">${LABEL[t.decision]}</span></td><td>${owner}</td><td>${ig}</td></tr>`;
    })
    .join("");
}
$("#log").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-tx]");
  if (!tr || e.target.closest("a")) return;
  state.selected = tr.dataset.tx;
  state.confirmPublish = null;
  chatNotice = null;
  renderAll();
});

function renderChips() {
  const h = state.health;
  if (!h) return;
  const eng = { rules: "Rules engine", gemini: "Gemini AI", anthropic: "Claude AI" }[h.engine] || h.engine;
  const msgOn = h.messaging.accountConfigured;
  const chips = [
    ["on", `Engine · ${eng}`],
    ["on", "Kaspa mainnet API"],
    [h.zernio ? "on" : "off", `Zernio ${h.zernio ? "connected" : "off"}`],
    [msgOn ? "on" : "warn", `${h.messaging.platform === "telegram" ? "Telegram" : "WhatsApp/Telegram"} ${msgOn ? "on" : "· later"}`],
    [h.instagramConfigured ? "on" : "off", `Instagram ${h.instagramConfigured ? "ready" : "off"}`],
    [h.webhook?.webhookStatus === "active" ? "on" : "warn", `Webhook · ${h.webhook?.webhookStatus === "active" ? "live" : h.webhook?.webhookStatus || "local"}`],
  ];
  $("#chips").innerHTML = chips.map(([cls, txt]) => `<span class="chip ${cls}"><span class="dot"></span>${esc(txt)}</span>`).join("");
}

function renderAll() {
  renderChips();
  renderVerdict();
  renderPhone();
  renderLog();
}

// ── Polling ────────────────────────────────────────────────────────────────
let lastSig = "";
async function refresh() {
  try {
    const [txRes, hRes] = await Promise.all([fetch("/api/txs"), fetch("/api/health")]);
    state.txs = (await txRes.json()).txs;
    state.health = await hRes.json();
    const sig = JSON.stringify([state.txs.map((t) => [t.txId, t.updated_at]), state.selected, state.confirmPublish, state.health.webhook, chatNotice]);
    if (sig !== lastSig) {
      lastSig = sig;
      if (!state.selected && state.txs[0]) state.selected = state.txs[0].txId;
      renderAll();
    }
  } catch {
    /* server restarting */
  }
}
refresh();
setInterval(refresh, 1500);
