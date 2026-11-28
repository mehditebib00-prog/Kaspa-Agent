#!/usr/bin/env node
// First-run helper: creates .env from .env.example (never overwrites) and checks the environment.
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const envFile = path.join(root, ".env");
const example = path.join(root, ".env.example");

const [major] = process.versions.node.split(".").map(Number);
if (major < 20) {
  console.error(`✗ Node ${process.versions.node} detected. KaspaGuard needs Node 20 or newer (https://nodejs.org).`);
  process.exit(1);
}
console.log(`✓ Node ${process.versions.node}`);

if (fs.existsSync(envFile)) console.log("✓ .env already exists (left unchanged)");
else {
  fs.copyFileSync(example, envFile);
  console.log("✓ Created .env from .env.example");
}

try {
  require("@resvg/resvg-js");
  console.log("✓ PNG card renderer available");
} catch {
  console.log("• PNG card renderer not available on this platform: SVG preview and ALERT_BANNER_URL are used instead");
}

console.log(`
Next:
  npm test            run the test suite (offline)
  npm start           start KaspaGuard → http://localhost:3001

Everything works without keys (DEMO_MODE). Optional, in .env:
  GROQ_API_KEY                 AI risk analysis + reply interpretation
  ZERNIO_API_KEY               Zernio (Telegram / Instagram)
  ZERNIO_TELEGRAM_ACCOUNT_ID   Telegram group for fraud alerts
  ZERNIO_INSTAGRAM_ACCOUNT_ID  Instagram account for community warnings
  then: npm run public         public URL + automatic Zernio webhook
`);
