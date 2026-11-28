// Verifies out/kaspaguard-explainer.mp4: duration, decodable audio with real signal, and sample frames.
const fs = require("node:fs");
const path = require("node:path");
const puppeteer = require("puppeteer-core");
(async () => {
  const file = path.join(__dirname, "out", "kaspaguard-explainer.mp4");
  const b64 = fs.readFileSync(file).toString("base64");
  const browser = await puppeteer.launch({ executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", headless: "new", defaultViewport: { width: 960, height: 540 }, args: ["--autoplay-policy=no-user-gesture-required"] });
  const page = await browser.newPage();
  await page.setContent('<video id="v" muted playsinline style="width:960px;height:540px;display:block"></video>');
  const info = await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
    const v = document.getElementById("v");
    v.src = url;
    await new Promise((r, j) => { v.onloadedmetadata = r; v.onerror = () => j(new Error("video failed to load")); });
    // Fragmented MP4 from MediaRecorder may report Infinity until seeked to the end.
    if (!isFinite(v.duration)) { v.currentTime = 1e6; await new Promise((r) => (v.ondurationchange = r)); }
    const ac = new AudioContext();
    const audio = await ac.decodeAudioData(bytes.buffer.slice(0));
    const ch = audio.getChannelData(0);
    let peak = 0, sum = 0;
    for (let i = 0; i < ch.length; i += 50) { const a = Math.abs(ch[i]); peak = Math.max(peak, a); sum += a * a; }
    return { width: v.videoWidth, height: v.videoHeight, duration: v.duration, audioSeconds: audio.duration, audioPeak: +peak.toFixed(3), audioRms: +Math.sqrt(sum / (ch.length / 50)).toFixed(4) };
  }, b64);
  console.log(JSON.stringify(info));
  for (const t of [4, 20, 38, 59]) {
    await page.evaluate((t) => new Promise((r) => { const v = document.getElementById("v"); v.onseeked = r; v.currentTime = t; }), t);
    await (await page.$("#v")).screenshot({ path: path.join(__dirname, "out", `frame-${t}.png`) });
  }
  console.log("frames written");
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
