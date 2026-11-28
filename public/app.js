// KaspaGuard dashboard: talks only to this server's own API and polls every 1.5 s.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => (a && a.length > 26 ? `${a.slice(0, a.indexOf(":") + 7)}…${a.slice(-6)}` : a || "—");
const kas = (n) => (n == null ? "unverified" : `${Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 })} KAS`);
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour12: false });

const COLOR = { ALLOW: "var(--allow)", SPLIT: "var(--split)", PENDING_2FA: "var(--twofa)", BLOCK: "var(--block)" };
const LABEL = { ALLOW: "ALLOW", SPLIT: "SPLIT", PENDING_2FA: "PENDING 2FA", BLOCK: "BLOCKED" };
const STATUS_LABEL = {
  ANALYZING: "Analyzing",
  ALLOWED: "Allowed",
  AWAITING_OWNER: "Awaiting owner",
  BLOCKED: "Blocked",
  FROZEN: "Frozen by owner",
  PUBLISHING: "Publishing alert",
  PUBLISHED: "Community alerted",
  PUBLISH_FAILED: "Publish failed",
  FAILED: "Failed",
};
const SC_COLOR = { safe: "var(--allow)", savings: "var(--split)", medium: "var(--twofa)", critical: "var(--block)" };
const PROVIDER = { groq: "Groq", gemini: "Gemini", rules: "Rules" };
const VIA = { "telegram-inbox": "via Telegram · inbox", "telegram-webhook": "via Telegram · webhook", simulated: "simulated in dashboard", "telegram-group": "via Telegram" };
const QUICK = ["yes, post it", "no", "yes, note: reported by several users", "oui", "non", "not sure"];

const state = { txs: [], health: null, scenarios: [], selected: null, armed: null, busy: false, notice: null, updatedAt: null };

// ── Actions ───────────────────────────────────────────────────────────────
async function analyze(body) {
  if (state.busy) return;
  state.busy = true;
  document.querySelectorAll(".scenario").forEach((b) => (b.disabled = true));
  $("#formError").hidden = true;
  try {
    const res = await fetch("/api/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.details ? data.details.join(" · ") : data.error);
    state.selected = data.txId;
    state.armed = null;
    state.notice = null;
    await refresh(true);
  } catch (e) {
    $("#formError").textContent = e.message;
    $("#formError").hidden = false;
    $("details.custom").open = true;
  } finally {
    state.busy = false;
    document.querySelectorAll(".scenario").forEach((b) => (b.disabled = false));
  }
}

async function post(body) {
  const res = await fetch("/api/webhooks/zernio", { method: "POST", headers: { "content-type": "application/json", "x-kaspaguard-simulated": "1" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  state.notice = !res.ok && (data.error || data.reply) ? data.error || data.reply : null;
  await refresh(true);
}

function ownerCommand(txId, command) {
  // Publishing to a real Instagram account needs a second tap.
  if (command === "PUBLISH" && state.health?.instagram?.live && state.armed !== txId) {
    state.armed = txId;
    return renderPhone();
  }
  state.armed = null;
  return post({ txId, reply: command });
}
const telegramReply = (txId, replyText) => post({ txId, replyText });

// ── Rendering ─────────────────────────────────────────────────────────────
function renderTiles() {
  const h = state.health;
  if (!h) return;
  const ai = h.ai || { provider: "rules" };
  const engine = ai.provider === "rules" ? "Active · Rules" : `Active · ${PROVIDER[ai.provider] || ai.provider} AI + Rules`;
  const tiles = [
    ["Wallet status", "Protected", "ok"],
    ["Risk engine", engine, "ok"],
    ["Kaspa network", h.demoMode ? "TESTNET (demo)" : "Live API", "ok"],
    ["Zernio", h.zernio.connected ? "CONNECTED" : "Not configured", h.zernio.connected ? "ok" : "warn"],
    ["Owner channel", h.telegramGroup?.live ? "TELEGRAM GROUP" : h.messaging.live ? h.messaging.platform.toUpperCase() : "Simulated", h.telegramGroup?.live || h.messaging.live ? "ok" : "warn"],
    ["Webhook", h.webhook.webhookStatus === "active" ? "Live · signed" : h.inboxPoller?.enabled ? "Inbox polling" : "Local", h.webhook.webhookStatus === "active" || h.inboxPoller?.enabled ? "ok" : "warn"],
  ];
  $("#tiles").innerHTML = tiles.map(([k, v, c]) => `<dl class="tile ${c}"><dt>${k}</dt><dd><span class="dot"></span>${esc(v)}</dd></dl>`).join("");
  $("#banner").textContent = h.demoMode ? "DEMO / TESTNET · Pre-transaction firewall · KaspaGuard never moves funds" : "Pre-transaction firewall · KaspaGuard never moves funds";
}

function renderChecklist() {
  const items = state.health?.setup || [];
  const ok = items.filter((i) => i.ok).length;
  $("#systemSummary").textContent = items.length ? `${ok}/${items.length} live` : "";
  $("#checklist").innerHTML = items
    .map((i) => `<li><span class="${i.ok ? "ok" : "off"}">${i.ok ? "✓" : "○"}</span><div><b>${esc(i.label)}</b><span>${esc(i.detail)}</span>${!i.ok && i.hint ? `<em>${esc(i.hint)}</em>` : ""}</div></li>`)
    .join("");
}

function renderScenarios() {
  $("#scenarios").innerHTML = state.scenarios
    .map(
      (s) => `<button class="scenario" data-id="${s.id}" style="--sc:${SC_COLOR[s.id] || "var(--kas)"}">
        <span class="tag">${esc(s.name)}</span>
        <span><b>${esc(s.title)}</b><small>${esc(s.input.amountKas)} KAS${s.input.rule ? ` · “${esc(s.input.rule)}”` : ""}</small></span>
        <span class="exp">expected<em>${esc(LABEL[s.expected] || s.expected)}</em></span>
      </button>`,
    )
    .join("");
  if (!state.scenarios.length) $("#scenarios").innerHTML = `<p class="muted small">Demo scenarios are available when DEMO_MODE=true.</p>`;
}

const selected = () => state.txs.find((t) => t.txId === state.selected) || null;
const has = (t, prefix) => t.history.some((h) => h.event.startsWith(prefix));

function renderFlow() {
  const t = selected();
  const S = (label, value, cls) => `<div class="step ${cls}"><b>${label}</b><span>${esc(value)}</span></div>`;
  if (!t) {
    $("#flow").innerHTML = ["Transaction", "Kaspa data", "AI analysis", "Risk score", "Decision", "Owner alert", "Publish", "Instagram"].map((l) => S(l, "—", "")).join("");
    return;
  }
  const ctx = t.onChainContext || {};
  const flagged = t.original_decision === "PENDING_2FA" || t.original_decision === "BLOCK";
  const aiUsed = t.ai_risk_score != null;
  const aiLabel = aiUsed ? `${PROVIDER[t.engine] || t.engine} · ${t.ai_risk_score}/100` : t.engine === "rules-fallback" ? "Unavailable → rules" : "Rules only";
  const decCls = t.original_decision === "BLOCK" ? "bad" : t.original_decision === "PENDING_2FA" ? "wait" : "done";
  const alertVal = !flagged ? "Not needed" : t.owner_alert?.sent ? (t.owner_alert.channel === "telegram-group" ? "Telegram · sent" : `Sent · ${t.owner_alert.channel}`) : t.owner_alert?.simulated ? "Simulated" : "Failed";
  const prompt = t.instagram_prompt?.status;
  const pub =
    t.status === "PUBLISHED" ? ["Published", "done"]
    : t.status === "PUBLISHING" ? ["Publishing…", "wait"]
    : t.status === "PUBLISH_FAILED" ? ["Failed", "bad"]
    : prompt === "DECLINED" ? ["Owner said no", "skip"]
    : prompt === "CLOSED" ? ["Not needed", "skip"]
    : prompt === "ASKED" ? ["Asked in Telegram", "wait"]
    : flagged ? ["Owner can publish", "wait"] : ["Not needed", "skip"];
  const ig = t.instagram?.url ? ["Live post", "done"] : t.instagram?.simulated && t.status === "PUBLISHED" ? ["Simulated", "done"] : t.status === "PUBLISHED" ? ["Link pending", "wait"] : ["—", flagged ? "" : "skip"];
  $("#flow").innerHTML = [
    S("Transaction", `${t.amountKas} KAS`, "done"),
    S("Kaspa data", ctx.sender?.verified ? `${kas(ctx.sender.balanceKas)} balance` : "Unverified", ctx.sender?.verified ? "done" : "wait"),
    S("AI analysis", aiLabel, aiUsed ? "done" : "skip"),
    S("Risk score", `${t.risk_score}/100`, decCls),
    S("Decision", LABEL[t.original_decision], decCls),
    S("Owner alert", alertVal, !flagged ? "skip" : t.owner_alert?.sent || t.owner_alert?.simulated ? "done" : "bad"),
    S("Publish", pub[0], pub[1]),
    S("Instagram", ig[0], ig[1]),
  ].join("");
}

function gauge(score, color) {
  const r = 56;
  const c = 2 * Math.PI * r;
  return `<div class="gauge"><svg viewBox="0 0 132 132"><circle cx="66" cy="66" r="${r}" fill="none" stroke="var(--line)" stroke-width="11"/>
    <circle class="bar" cx="66" cy="66" r="${r}" fill="none" stroke="${color}" stroke-width="11" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c}" data-target="${c * (1 - score / 100)}"/></svg>
    <div class="val"><div><b style="color:${color}">${score}</b><span>RISK / 100</span></div></div></div>`;
}

function ownerApproval(t) {
  if (t.status === "AWAITING_OWNER") return "PENDING";
  if (has(t, "OWNER_APPROVED")) return "APPROVED";
  if (has(t, "OWNER_FROZE")) return "FROZEN";
  if (t.original_decision === "BLOCK") return "Not approvable";
  return "Not required";
}

const flashed = new Set();
function renderTx() {
  const t = selected();
  const box = $("#tx");
  if (!t) return;
  $("#txId").textContent = t.txId;
  const ctx = t.onChainContext || {};
  const r = ctx.recipient || {};
  const color = COLOR[t.original_decision];
  const recipientLabel = r.label || (r.isNewAddress ? (r.verified ? "New recipient" : "Unverified recipient") : `${Number(r.txCount).toLocaleString()} tx history`);
  const factors = (t.factors || []).filter((f) => !f.startsWith("AI:"));
  const statusChanged = t.decision !== t.original_decision;

  box.className = "tx";
  box.innerHTML = `
    <div class="tx-amount"><strong>${esc(t.amountKas)} KAS</strong><span class="to">→ <b>${esc(recipientLabel)}</b> <span class="mono muted">${esc(short(t.toAddress))}</span></span></div>
    <div class="tx-main">
      ${gauge(t.risk_score, color)}
      <div>
        <div class="decision" style="color:${color};border-color:${color};background:color-mix(in oklab, ${color} 10%, transparent)">${LABEL[t.original_decision]}</div>
        <p class="reason">${esc(t.reason.split(" AI: ")[0])}</p>
        <div class="scores"><span class="score-chip">Basis <b>${esc((t.decision_basis || "").replace(/_/g, " "))}</b></span></div>
      </div>
    </div>
    ${t.split ? `<div class="split-bar"><div style="width:${(1 - t.split_ratio) * 100}%;background:var(--allow)"></div><div style="width:${t.split_ratio * 100}%;background:var(--split)"></div></div>
      <div class="split-legend"><span>Recipient <b>${kas(t.split.recipientKas)}</b></span><span>Vault <b>${kas(t.split.vaultKas)}</b> (${Math.round(t.split_ratio * 100)}%)</span></div>` : ""}
    <ul class="factors">${factors.length ? factors.map((f) => `<li>${esc(f)}</li>`).join("") : `<li class="none">No rule triggered: within your policy</li>`}</ul>
    <dl class="meta-grid">
      <div><dt>Owner approval</dt><dd style="color:${t.status === "AWAITING_OWNER" ? "var(--twofa)" : "var(--ink)"}">${ownerApproval(t)}</dd></div>
      <div><dt>Status</dt><dd>${esc(STATUS_LABEL[t.status] || t.status)}${statusChanged ? ` → ${LABEL[t.decision]}` : ""}</dd></div>
      <div><dt>Wallet share</dt><dd>${ctx.drainRatio == null ? "unknown" : `${(ctx.drainRatio * 100).toFixed(ctx.drainRatio < 0.01 ? 2 : 0)}%`}</dd></div>
    </dl>
    <p class="note">Data: ${esc(ctx.sender?.source || "")}</p>`;
  requestAnimationFrame(() => {
    const bar = box.querySelector(".gauge .bar");
    if (bar) bar.style.strokeDashoffset = bar.dataset.target;
  });
  if (t.original_decision === "BLOCK" && !flashed.has(t.txId)) {
    flashed.add(t.txId);
    $("#txCard").classList.remove("flash");
    void $("#txCard").offsetWidth;
    $("#txCard").classList.add("flash");
  }
  renderAiPanel(t);
  renderTimeline(t);
}

function renderAiPanel(t) {
  const panel = $("#aiPanel");
  panel.hidden = false;
  const model = state.health?.ai?.model;
  const bar = (label, v, color) =>
    `<div class="bar-row"><span>${label}</span><div class="bar-track"><div class="bar-fill" style="width:${v ?? 0}%;background:${color}"></div></div><b>${v ?? "—"}</b></div>`;
  if (t.ai) {
    panel.innerHTML = `
      <div class="ai-head"><b>AI analysis · ${esc(PROVIDER[t.ai.model] || t.ai.model)}</b><span>${esc(model || "")} · advisory</span></div>
      <div class="bars">
        ${bar("Rules", t.deterministic_risk_score, "var(--kas)")}
        ${bar("AI", t.ai.riskScore, "var(--split)")}
        ${bar("Final", t.risk_score, COLOR[t.original_decision])}
      </div>
      <p class="ai-reason">${esc(t.ai.reason)}</p>
      ${t.ai.factors?.length ? `<ul class="factors" style="margin-top:8px">${t.ai.factors.map((f) => `<li class="ai">${esc(f)}</li>`).join("")}</ul>` : ""}
      <p class="ai-off">AI suggested <b>${esc(LABEL[t.ai.decision] || t.ai.decision)}</b>. Rules set the floor; the AI can only raise risk, never lower it.</p>`;
  } else {
    panel.innerHTML = `
      <div class="ai-head"><b>AI analysis</b><span>${t.engine === "rules-fallback" ? "unavailable" : "not configured"}</span></div>
      <div class="bars">${bar("Rules", t.deterministic_risk_score, "var(--kas)")}${bar("Final", t.risk_score, COLOR[t.original_decision])}</div>
      <p class="ai-off">${t.engine === "rules-fallback" ? `The AI call failed (${esc(t.ai_error || "error")}), so the deterministic rules decided alone. No AI result was invented.` : "Running on deterministic rules only. Add GROQ_API_KEY to .env to add AI analysis."}</p>`;
  }
}

function renderTimeline(t) {
  $("#timelineWrap").hidden = false;
  $("#timelineCount").textContent = `${t.history.length} events`;
  const cls = (e) => (/BLOCK|FAILED|FROZE|DECLINED/.test(e) ? "bad" : /PENDING|ASKED|UNCLEAR|AWAIT|SIMULATED/.test(e) ? "warn" : "");
  const pretty = (e) => e.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
  $("#timeline").innerHTML = t.history.map((h) => `<li class="${cls(h.event)}"><time>${time(h.at)}</time>${esc(pretty(h.event))}</li>`).join("");
}

function interpretationTag(i) {
  if (!i) return "";
  const k = i.should_post === true ? "yes" : i.should_post === false ? "no" : "unclear";
  const label = k === "yes" ? "understood: YES, post" : k === "no" ? "understood: NO, don't post" : "understood: unclear, asked again";
  return `<span class="interp-tag ${k}">${label} · ${esc(i.engine)}${i.note ? ` · note “${esc(i.note)}”` : ""}</span>`;
}

function renderPhone() {
  const t = selected();
  const h = state.health;
  const tg = h?.telegramGroup?.live;
  const live = h?.messaging?.live || tg;
  $("#channel").textContent = tg ? "Telegram group · live via Zernio" : live ? `Live via ${h.messaging.platform}` : "Telegram not connected · simulated";
  $("#phoneSub").textContent = tg ? "fraud desk · live" : "security alerts · demo";
  const chat = $("#chat");
  const ig = $("#ig");
  const composer = $("#composer");
  const prompt = t?.instagram_prompt;

  composer.hidden = !prompt;
  if (prompt) {
    const open = prompt.status === "ASKED" || prompt.status === "DECLINED";
    $("#replyText").disabled = !open;
    $("#quick").innerHTML = open ? QUICK.map((q) => `<button type="button" data-q="${esc(q)}">${esc(q)}</button>`).join("") : "";
    const interp = h?.ai?.provider && h.ai.provider !== "rules" ? `${PROVIDER[h.ai.provider]} AI` : "the keyword rules (add GROQ_API_KEY for AI)";
    $("#composerHint").textContent = open
      ? `Simulates your Telegram reply (stays in the dashboard, never posted to the group). Read by ${interp}.${h?.instagram?.live ? " A “yes” posts publicly on Instagram." : ""}`
      : `Instagram decision: ${prompt.status.toLowerCase()}.`;
  }

  if (!t || !t.messages.length) {
    chat.innerHTML = `<p class="chat-empty">${t ? `${LABEL[t.decision]}: no owner action needed.` : "Alerts for PENDING 2FA and BLOCK arrive here."}</p>`;
    ig.hidden = true;
    return;
  }
  const canApprove = t.status === "AWAITING_OWNER";
  const canPublish = ["AWAITING_OWNER", "BLOCKED", "FROZEN", "PUBLISH_FAILED"].includes(t.status);
  const armed = state.armed === t.txId;
  const firstAlert = t.messages.findIndex((x) => x.kind === "alert" || x.kind === "group-alert");
  const html = t.messages.map((m, i) => {
    const mine = m.direction === "in";
    const meta = mine
      ? `${VIA[m.source] || m.source || ""}${m.sender ? ` · ${esc(m.sender)}` : ""}`
      : m.delivered ? (m.channel === "telegram-group" ? "sent to Telegram" : "delivered") : m.simulated ? "simulated (not sent)" : "not delivered";
    let actions = "";
    if (i === firstAlert && m.kind === "alert") {
      actions = `<div class="actions">
        ${t.original_decision === "PENDING_2FA" ? `<button data-c="APPROVE" ${canApprove ? "" : "disabled"}>✅ APPROVE</button><button data-c="FREEZE" ${canApprove ? "" : "disabled"}>🧊 FREEZE</button>` : ""}
        <button data-c="PUBLISH" class="${armed ? "armed" : ""}" ${canPublish ? "" : "disabled"}>${armed ? "Tap again: post publicly to Instagram" : "📢 PUBLISH"}</button></div>`;
    } else if (i === firstAlert && m.kind === "group-alert" && t.original_decision === "PENDING_2FA") {
      actions = `<div class="actions"><button data-c="APPROVE" ${canApprove ? "" : "disabled"}>✅ APPROVE transfer</button><button data-c="FREEZE" ${canApprove ? "" : "disabled"}>🧊 FREEZE transfer</button></div>`;
    }
    return `<div class="bubble ${mine ? "owner" : "kg"}">${esc(m.text)}${actions}${mine ? interpretationTag(m.interpretation) : ""}<span class="meta">${time(m.at)} · ${meta}</span></div>`;
  });
  if (state.notice) html.push(`<div class="bubble sys">${esc(state.notice)}</div>`);
  chat.innerHTML = html.join("");
  chat.scrollTop = chat.scrollHeight;
  chat.querySelectorAll("button[data-c]").forEach((b) => b.addEventListener("click", () => ownerCommand(t.txId, b.dataset.c)));

  const showIg = ["PUBLISHING", "PUBLISHED", "PUBLISH_FAILED"].includes(t.status);
  ig.hidden = !showIg;
  if (showIg) {
    const src = `/api/alert-card/${t.txId}.png`;
    if ($("#igCard").getAttribute("src") !== src) $("#igCard").src = src;
    $("#igStatus").textContent = t.instagram.simulated ? "simulated (not posted)" : t.instagram.url ? "published" : t.status === "PUBLISH_FAILED" ? "failed" : "publishing";
    $("#igLink").hidden = !t.instagram.url;
    if (t.instagram.url) $("#igLink").href = t.instagram.url;
  }
}

function renderLog() {
  const rows = state.txs;
  $("#logCount").textContent = rows.length ? `${rows.length} analyzed` : "";
  if (!rows.length) return;
  $("#log").innerHTML = rows
    .map((t) => {
      const c = COLOR[t.original_decision];
      const ig = t.instagram?.url ? `<a href="${esc(t.instagram.url)}" target="_blank" rel="noreferrer">Post ↗</a>` : t.instagram?.simulated ? "simulated" : t.instagram_prompt?.status === "DECLINED" ? "owner said no" : "—";
      return `<tr data-tx="${t.txId}" class="${t.txId === state.selected ? "sel" : ""}">
        <td class="muted mono">${time(t.created_at)}</td><td class="mono">${t.txId}</td><td class="mono">${esc(t.amountKas)} KAS</td>
        <td class="mono">${esc(short(t.toAddress))}</td><td class="mono">${t.risk_score}${t.ai_risk_score != null ? ` <span class="muted">(AI ${t.ai_risk_score})</span>` : ""}</td>
        <td><span class="pill" style="color:${c};border-color:${c}">${LABEL[t.original_decision]}</span></td>
        <td>${esc(STATUS_LABEL[t.status] || t.status)}</td><td>${ig}</td></tr>`;
    })
    .join("");
}

function renderAll() {
  renderTiles();
  renderChecklist();
  renderFlow();
  renderTx();
  renderPhone();
  renderLog();
  if (typeof renderWalletPanels === "function") renderWalletPanels();
  if (typeof renderAnalysisPanels === "function") renderAnalysisPanels();
}

// ── Events ────────────────────────────────────────────────────────────────
$("#scenarios").addEventListener("click", (e) => {
  const b = e.target.closest(".scenario");
  const s = b && state.scenarios.find((x) => x.id === b.dataset.id);
  if (s) analyze(s.input);
});
$("#form").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  analyze({ fromAddress: f.fromAddress.value, toAddress: f.toAddress.value, amountKas: f.amountKas.value, rule: f.rule.value, vaultAddress: f.vaultAddress.value });
});
$("#log").addEventListener("click", (e) => {
  const tr = e.target.closest("tr[data-tx]");
  if (!tr || e.target.closest("a")) return;
  state.selected = tr.dataset.tx;
  state.armed = null;
  state.notice = null;
  refresh(true);
});
$("#composer").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#replyText");
  const t = selected();
  if (!t || !input.value.trim()) return;
  const text = input.value.trim();
  input.value = "";
  telegramReply(t.txId, text);
});
$("#quick").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-q]");
  const t = selected();
  if (b && t) telegramReply(t.txId, b.dataset.q);
});

// ── Polling ───────────────────────────────────────────────────────────────
let lastSig = "";
async function refresh(force) {
  try {
    const [txs, health] = await Promise.all([fetch("/api/txs").then((r) => r.json()), fetch("/api/health").then((r) => r.json())]);
    state.txs = txs.txs;
    state.health = health;
    state.updatedAt = new Date();
    if (!state.selected && state.txs[0]) state.selected = state.txs[0].txId;
    const sig = JSON.stringify([state.txs.map((t) => [t.txId, t.updated_at]), state.selected, state.armed, state.notice, health.webhook, health.setup, health.ai]);
    if (force || sig !== lastSig) {
      lastSig = sig;
      renderAll();
    }
    $("#lastUpdate").textContent = `live · updated ${time(state.updatedAt.toISOString())}`;
  } catch {
    $("#lastUpdate").textContent = "server unreachable, retrying…";
  }
}

(async function init() {
  const sc = await fetch("/api/demo/scenarios").then((r) => r.json()).catch(() => ({ scenarios: [] }));
  state.scenarios = sc.scenarios;
  renderScenarios();
  const first = state.scenarios[0]?.input;
  if (first) {
    const f = $("#form");
    for (const k of ["fromAddress", "toAddress", "amountKas", "rule", "vaultAddress"]) f[k].value = first[k] ?? "";
  }
  await refresh(true);
  setInterval(refresh, 1500);
})();
