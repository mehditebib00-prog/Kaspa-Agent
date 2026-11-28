// Records the KaspaGuard explainer (MP4, H.264 + AAC) with a locally installed Edge or Chrome.
//   node record.js                      → out/kaspaguard-explainer.mp4
//   node record.js --preview 3,12,25    → out/preview-<sec>.png stills
const fs = require("node:fs");
const path = require("node:path");
const puppeteer = require("puppeteer-core");
const { wavDuration } = require("./wavinfo");

const BROWSERS = [
  process.env.BROWSER_PATH,
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
].filter(Boolean);

const root = __dirname;
const out = path.join(root, "out");
fs.mkdirSync(out, { recursive: true });

const dataUrl = (file, type) => `data:${type};base64,${fs.readFileSync(file).toString("base64")}`;
const scenes = require("./script.json").map((s) => {
  const wav = path.join(root, "audio", `${s.id}.wav`);
  return { ...s, dur: wavDuration(wav), wav: fs.readFileSync(wav).toString("base64") };
});
const docs = path.join(root, "..", "docs");
const images = {
  dashboard: dataUrl(path.join(docs, "dashboard.png"), "image/png"),
  wallet: dataUrl(path.join(docs, "wallet.png"), "image/png"),
  card: dataUrl(path.join(docs, "fraud-card.png"), "image/png"),
};

(async () => {
  const executablePath = BROWSERS.find((p) => fs.existsSync(p));
  if (!executablePath) throw new Error("No Edge/Chrome found. Set BROWSER_PATH.");
  const browser = await puppeteer.launch({
    executablePath,
    headless: "new",
    defaultViewport: { width: 1920, height: 1080 },
    args: ["--autoplay-policy=no-user-gesture-required", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"],
  });
  const page = await browser.newPage();
  await page.goto("file://" + path.join(root, "scene.html").replace(/\\/g, "/"));
  const payload = { scenes, images };

  const pi = process.argv.indexOf("--preview");
  if (pi > -1) {
    for (const sec of process.argv[pi + 1].split(",").map(Number)) {
      await page.evaluate((p, at) => window.preview(p, at), payload, sec);
      const el = await page.$("canvas");
      await el.screenshot({ path: path.join(out, `preview-${sec}.png`) });
      console.log("still", sec);
    }
  } else {
    const file = path.join(out, "kaspaguard-explainer.mp4");
    const started = Date.now();
    const res = await page.evaluate((p) => window.render({ ...p, mime: "video/mp4;codecs=avc1.640028,mp4a.40.2", bitrate: 2_500_000 }), payload);
    const SLICE = 4 * 1024 * 1024;
    const fd = fs.openSync(file, "w");
    for (let off = 0; off < res.bytes; off += SLICE) {
      const b64 = await page.evaluate((o, n) => window.readVideo(o, n), off, SLICE);
      fs.writeSync(fd, Buffer.from(b64, "base64"));
    }
    fs.closeSync(fd);
    console.log(`recorded ${res.total.toFixed(1)}s (${res.mime}, ${res.chunks} chunks) in ${((Date.now() - started) / 1000).toFixed(0)}s → ${file} (${(fs.statSync(file).size / 1e6).toFixed(1)} MB)`);
  }
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
