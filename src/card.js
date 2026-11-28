// Deterministic fraud-alert card: SVG generated locally, rendered to PNG locally (no external image service).
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function wrap(text, maxChars, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    if ((line + " " + w).trim().length > maxChars) {
      if (line) lines.push(line);
      line = w;
    } else line = (line + " " + w).trim();
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = lines[maxLines - 1].replace(/\s*\S*$/, "") + "…";
  }
  return lines;
}

const ACTION_LABEL = {
  BLOCKED: "TRANSFER HELD BEFORE BROADCAST",
  FROZEN: "TRANSFER FROZEN BY OWNER",
  AWAITING_OWNER: "TRANSFER FROZEN BY OWNER",
  PUBLISHING: "TRANSFER HELD BEFORE BROADCAST",
  PUBLISHED: "TRANSFER HELD BEFORE BROADCAST",
  PUBLISH_FAILED: "TRANSFER HELD BEFORE BROADCAST",
};

/** Builds the 1080×1080 card. Contains no wallet-owner information: only the flagged recipient. */
function renderCardSvg({ riskScore, toAddress, reason, status }) {
  // DejaVu is bundled (dejavu-fonts-ttf) so the PNG renders identically on every OS, even without system fonts.
  const sans = "DejaVu Sans, Segoe UI, Inter, Arial, Helvetica, sans-serif";
  const mono = "DejaVu Sans Mono, Consolas, JetBrains Mono, Courier New, monospace";
  const addr = String(toAddress || "");
  const [addrA, addrB] = [addr.slice(0, Math.ceil(addr.length / 2)), addr.slice(Math.ceil(addr.length / 2))];
  const reasonLines = wrap(reason, 44, 4);
  const action = ACTION_LABEL[status] || "TRANSFER HELD BEFORE BROADCAST";
  const pct = Math.max(0, Math.min(100, Number(riskScore) || 0));

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d1117"/><stop offset="1" stop-color="#05070a"/></linearGradient>
    <linearGradient id="bar" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#f59e0b"/><stop offset="1" stop-color="#ef4444"/></linearGradient>
  </defs>
  <rect width="1080" height="1080" fill="url(#bg)"/>
  <rect x="0" y="0" width="1080" height="14" fill="#ef4444"/>
  <g transform="translate(80,96)">
    <path d="M28 0 0 11v19c0 17 12 32 28 36 16-4 28-19 28-36V11L28 0Z" fill="none" stroke="#49eacb" stroke-width="4"/>
    <path d="M17 33l8 8 15-16" fill="none" stroke="#49eacb" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
    <text x="80" y="30" fill="#e8eef4" font-family="${sans}" font-size="34" font-weight="800" letter-spacing="6">KASPA GUARD</text>
    <text x="80" y="62" fill="#ef4444" font-family="${sans}" font-size="24" font-weight="700" letter-spacing="8">SECURITY ALERT</text>
  </g>
  <text x="80" y="300" fill="#9fb0c0" font-family="${sans}" font-size="26" font-weight="600" letter-spacing="4">RISK SCORE</text>
  <text x="80" y="400" fill="#ef4444" font-family="${sans}" font-size="120" font-weight="800">${pct}<tspan fill="#64748b" font-size="56" font-weight="600">/100</tspan></text>
  <rect x="80" y="428" width="920" height="16" rx="8" fill="#1e2732"/>
  <rect x="80" y="428" width="${(920 * pct) / 100}" height="16" rx="8" fill="url(#bar)"/>
  <text x="80" y="520" fill="#9fb0c0" font-family="${sans}" font-size="26" font-weight="600" letter-spacing="4">FLAGGED RECIPIENT</text>
  <text x="80" y="566" fill="#e8eef4" font-family="${mono}" font-size="31">${esc(addrA)}</text>
  <text x="80" y="606" fill="#e8eef4" font-family="${mono}" font-size="31">${esc(addrB)}</text>
  <text x="80" y="680" fill="#9fb0c0" font-family="${sans}" font-size="26" font-weight="600" letter-spacing="4">REASON</text>
  ${reasonLines.map((l, i) => `<text x="80" y="${724 + i * 42}" fill="#d6dee6" font-family="${sans}" font-size="32">${esc(l)}</text>`).join("\n  ")}
  <rect x="80" y="900" width="920" height="72" rx="14" fill="#ef4444" fill-opacity="0.12" stroke="#ef4444" stroke-width="2"/>
  <text x="540" y="947" fill="#ef4444" font-family="${sans}" font-size="26" font-weight="800" letter-spacing="2" text-anchor="middle">ACTION: ${esc(action)}</text>
  <text x="540" y="1040" fill="#64748b" font-family="${sans}" font-size="24" text-anchor="middle">Protected by KaspaGuard AI · pre-transaction firewall</text>
</svg>`;
}

// Native renderer + bundled fonts, resolved once. If the native module can't load on this
// platform, PNG rendering is unavailable: callers fall back to SVG / ALERT_BANNER_URL.
let renderer;
function loadRenderer() {
  if (renderer !== undefined) return renderer;
  try {
    const { Resvg } = require("@resvg/resvg-js");
    const path = require("node:path");
    const fs = require("node:fs");
    const dir = path.join(path.dirname(require.resolve("dejavu-fonts-ttf/package.json")), "ttf");
    const fontFiles = ["DejaVuSans.ttf", "DejaVuSans-Bold.ttf", "DejaVuSansMono.ttf"].map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f));
    renderer = { Resvg, font: { fontFiles, loadSystemFonts: fontFiles.length === 0, defaultFontFamily: "DejaVu Sans" } };
  } catch (e) {
    require("./log").warn("card.png.unavailable", { error: e.message });
    renderer = null;
  }
  return renderer;
}

/** @returns {Buffer|null} PNG, or null when the native renderer isn't available here. */
function renderCardPng(card) {
  const r = loadRenderer();
  if (!r) return null;
  return new r.Resvg(renderCardSvg(card), { font: r.font }).render().asPng();
}

/** Caption: factual language only ("flagged", "high-risk"), no accusations. */
function fraudCaption({ riskScore, toAddress, reason, customNote }) {
  return [
    "🚨 KASPA FRAUD ALERT",
    "",
    `Risk: ${riskScore}/100`,
    "",
    "Flagged recipient:",
    toAddress,
    "",
    "Reason:",
    reason,
    ...(customNote ? ["", "Owner note:", customNote] : []),
    "",
    "Transfer held before broadcast by KaspaGuard AI. Treat this address as high-risk until verified.",
    "",
    "#Kaspa #KAS #CryptoSecurity #Web3Security",
  ].join("\n");
}

module.exports = { renderCardSvg, renderCardPng, fraudCaption };
