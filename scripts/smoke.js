#!/usr/bin/env node
// End-to-end smoke test: boots the real server (as a fresh clone would, with no keys),
// runs every demo scenario and the owner/Telegram flows over HTTP, then shuts down.
// All external integrations are forced off, so this never posts anywhere.
const { spawn } = require("node:child_process");
const path = require("node:path");
const net = require("node:net");

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

const OFF = {
  DEMO_MODE: "true",
  KASPA_MOCK: "true",
  ZERNIO_API_KEY: "",
  ZERNIO_TELEGRAM_ACCOUNT_ID: "",
  ZERNIO_INSTAGRAM_ACCOUNT_ID: "",
  ZERNIO_WHATSAPP_ACCOUNT_ID: "",
  ZERNIO_OWNER_PHONE: "",
  ZERNIO_WEBHOOK_SECRET: "",
  GROQ_API_KEY: "",
  GEMINI_API_KEY: "",
  AI_PROVIDER: "rules",
  PUBLIC_TUNNEL: "false",
  INBOX_POLL_MS: "0",
};

let failures = 0;
const check = (name, cond, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${name}${detail ? `  (${detail})` : ""}`);
  if (!cond) failures++;
};

(async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, ...OFF, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));

  const stop = (code) => {
    child.kill();
    if (code) console.log("\n--- server output ---\n" + output.slice(-3000));
    process.exit(code);
  };
  setTimeout(() => {
    console.log("✗ smoke test timed out");
    stop(1);
  }, 60_000).unref();

  // wait for the server
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }

  const json = async (p, body, headers = {}) => {
    const res = await fetch(base + p, body ? { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) } : {});
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  try {
    const health = await json("/api/health");
    check("server starts with no keys", health.status === 200 && health.body.ok, `demoMode=${health.body?.demoMode}`);
    check("setup checklist exposed", Array.isArray(health.body?.setup) && health.body.setup.length >= 6);
    check("dashboard served", (await fetch(base + "/")).status === 200);

    const { body: sc } = await json("/api/demo/scenarios");
    check("demo scenarios available", sc.scenarios.length === 4);
    const tx = {};
    for (const s of sc.scenarios) {
      const r = await json("/api/analyze", s.input);
      tx[s.id] = r.body.txId;
      check(`scenario ${s.name} → ${s.expected}`, r.status === 200 && r.body.decision === s.expected, `got ${r.body?.decision} ${r.body?.risk_score}`);
    }

    const approve = await json("/api/webhooks/zernio", { txId: tx.medium, reply: "APPROVE" }, { "x-kaspaguard-simulated": "1" });
    check("owner APPROVE on PENDING_2FA", approve.body?.status === "ALLOWED");

    const unclear = await json("/api/webhooks/zernio", { txId: tx.critical, replyText: "who sent this?" });
    check("ambiguous Telegram reply stays open", unclear.body?.should_post === null);
    const yes = await json("/api/webhooks/zernio", { txId: tx.critical, replyText: "oui, note: reported by several users" });
    check("Telegram yes → community alert (simulated)", yes.body?.should_post === true && yes.body?.status === "PUBLISHED", `note="${yes.body?.custom_note}"`);
    const dup = await json("/api/webhooks/zernio", { txId: tx.critical, reply: "PUBLISH" }, { "x-kaspaguard-simulated": "1" });
    check("second publish is idempotent", dup.body?.duplicate === true);

    const status = await json(`/api/tx-status/${tx.critical}`);
    check("tx-status reflects decision", status.body?.instagram_decision === "APPROVED" && status.body?.status === "PUBLISHED");

    const card = await fetch(`${base}/api/alert-card/${tx.critical}.png`, { redirect: "manual" });
    const png = card.status === 200 ? Buffer.from(await card.arrayBuffer()) : null;
    check("fraud card renders", (png && png.subarray(1, 4).toString() === "PNG") || card.status === 302, png ? "PNG" : "SVG fallback");

    const relSafe = await json(`/api/txs/${tx.safe}/release`);
    check("wallet: ALLOW transfer is released", relSafe.body?.ok === true && relSafe.body.outputs.length === 1 && relSafe.body.payload === `kaspaguard:${tx.safe}`);
    const relSplit = await json(`/api/txs/${tx.savings}/release`);
    check("wallet: SPLIT released as recipient + vault", relSplit.body?.outputs?.length === 2 && relSplit.body.outputs.reduce((a, o) => a + o.sompi, 0) === 15 * 1e8);
    const relCrit = await json(`/api/txs/${tx.critical}/release`);
    check("wallet: BLOCKED transfer is never released", relCrit.status === 409 && relCrit.body?.ok === false);
    const badBroadcast = await json(`/api/txs/${tx.safe}/broadcast`, { txIds: ["not-a-txid"] });
    check("wallet: malformed broadcast report rejected", badBroadcast.status === 400);

    const bad = await json("/api/analyze", { fromAddress: "kaspa:nope", toAddress: "x", amountKas: -1 });
    check("invalid input rejected", bad.status === 400);
  } catch (e) {
    check("smoke run", false, e.message);
  }
  console.log(failures ? `\n${failures} check(s) failed` : "\nAll smoke checks passed");
  stop(failures ? 1 : 0);
})();
