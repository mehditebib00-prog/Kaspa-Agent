# KaspaGuard

**A real-time AI financial firewall for Kaspa (KAS) wallets.**

Before a transfer goes out, KaspaGuard checks it against the owner's own policy, written in plain language. It also looks at live on-chain data from the Kaspa network and at common drainer patterns. Then it decides:

| Decision | Risk score | What happens |
|---|---|---|
| ✅ **ALLOW** | 0–39 | Safe, and the transfer follows the owner's rule. |
| 🔀 **SPLIT** | 40–69 | Medium risk, or the rule asks for savings or tax. A `split_ratio` of the amount goes to the vault. |
| 🔐 **PENDING_2FA** | 70–89 | High risk or over the owner's limit. The owner gets an alert on Telegram/WhatsApp and has to approve. |
| ⛔ **BLOCK** | 90–100 | Critical fraud or drainer pattern. The payment is blocked, and one tap warns the community on Instagram. |

The owner answers from their phone:

- **APPROVE** unlocks the transfer.
- **FREEZE** locks it.
- **PUBLISH** posts a fraud warning card to Instagram.

![KaspaGuard dashboard](docs/dashboard.png)

Built for a Finance × AI hackathon with Node.js + Express, [Zernio](https://zernio.com) (messaging, Instagram, webhooks) and the public Kaspa REST API.

---

## Quick start

```bash
npm install
cp .env.example .env     # add ZERNIO_API_KEY and account IDs
npm start                # local only   → http://localhost:3001
npm run public           # local + public webhook (recommended for the demo)
```

Open **http://localhost:3001** for the dashboard.

`npm run public` does the whole webhook setup itself:
1. It opens a public HTTPS tunnel to your machine with [localtunnel](https://github.com/localtunnel/localtunnel), giving a URL like `https://xyz.loca.lt`.
2. If `ZERNIO_WEBHOOK_SECRET` is empty, it generates one and saves it to `.env`.
3. It creates a Zernio webhook named **KaspaGuard** for `message.received`, `post.published`, `post.failed` and `post.partial`, pointing at `<tunnel>/api/webhooks/zernio`. On later runs it updates that same webhook to the new tunnel URL.
4. It asks Zernio to send a test event. When the event arrives and its signature checks out, the dashboard's **Webhook** chip shows *live*.

The tunnel URL changes each time you run it. That's fine: the webhook is re-pointed on every start.

## The dashboard

| Panel | What it shows |
|---|---|
| **Proposed transfer** | Four one-click scenarios (known merchant, savings split, over my limit, drainer attack) or any custom transfer and rule |
| **Firewall verdict** | Risk gauge, decision, reason, decision pipeline, the vault/recipient split, sender balance, share of wallet, recipient history, risk flags |
| **Owner's phone** | The alert exactly as the owner receives it, with APPROVE / FREEZE / PUBLISH. Until Telegram/WhatsApp is connected, replies are simulated locally through the same handler Zernio calls |
| **Community alert** | Preview of the fraud card, publish status and the Instagram link |
| **Incident log** | Every analyzed transfer, its decision, the owner's action and the Instagram post |

PUBLISH needs a second tap to confirm, because it posts publicly to your Instagram account.

## Decision engine

```
transfer ─► Kaspa REST lookups ─► deterministic signals ─► rules engine (or AI) ─► safety floor ─► verdict
              balance, tx count     limit, drain %,           Gemini / Claude          the owner's
                                    new address, savings %    optional, 8s timeout     limit always holds
```

- **On-chain context.** Sender balance comes from `GET /addresses/{addr}/balance`, converted from sompi to KAS. The recipient's balance and `/transactions-count` come from api.kaspa.org. `kaspatest:` addresses use the TN10 indexer. An unknown or unreachable address (400/404/422 or a timeout) counts as **new**, which is the protective default.
- **Rules engine (default).** The rules engine parses the KAS limit and the savings percentage from the rule. A transfer over the limit gets PENDING_2FA. BLOCK needs either a "block" rule or a full drainer pattern: over the limit, more than 50% of the wallet, and a brand-new recipient. It's deterministic, instant, and needs no API key.
- **Optional AI.** Set `GEMINI_API_KEY` (gemini-2.5-flash, JSON-schema output) or `ANTHROPIC_API_KEY` to have a model reason about the transfer with the KaspaGuard AI persona. If the AI is unavailable, the rules engine decides.
- **Safety floor.** No engine can return less than the owner's explicit limit. Going over "50 KAS" is always at least PENDING_2FA.

## Configuration (`.env`)

| Variable | Purpose |
|---|---|
| `PORT` | Default `3001` |
| `ZERNIO_API_KEY` | Zernio API key |
| `ZERNIO_INSTAGRAM_ACCOUNT_ID` | Instagram account that receives fraud alerts |
| `ZERNIO_MESSAGING_PLATFORM` | `telegram` or `whatsapp` |
| `ZERNIO_TELEGRAM_ACCOUNT_ID` / `ZERNIO_WHATSAPP_ACCOUNT_ID` | Zernio account that sends the alerts |
| `ZERNIO_OWNER_PHONE` | Owner's Telegram chat id or WhatsApp number (international format) |
| `ZERNIO_OWNER_CONVERSATION_ID` | Optional. Learned automatically from the owner's first message |
| `ZERNIO_WEBHOOK_SECRET` | Webhook signing secret. Auto-generated by `npm run public` |
| `PUBLIC_TUNNEL` / `TUNNEL_SUBDOMAIN` | Run in public mode without the flag, or try for a fixed subdomain |
| `ALLOW_MANUAL_REPLIES` | Simulated replies from the dashboard (localhost only) |
| `DEFAULT_THRESHOLD_KAS` | Limit used when the rule doesn't name one (default `20`) |
| `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `AI_PROVIDER` | Optional AI engines. `AI_PROVIDER=rules` forces the rules engine |
| `ALERT_BANNER_URL` | Fallback Instagram image |

## Connecting Telegram (next step)

1. Connect your Telegram bot in the Zernio dashboard, then copy its account id.
2. Send any message to the bot from your own Telegram account. Bots can only message people who wrote to them first.
3. In `.env`:
   ```
   ZERNIO_MESSAGING_PLATFORM=telegram
   ZERNIO_TELEGRAM_ACCOUNT_ID=<account id>
   ZERNIO_OWNER_PHONE=<your Telegram chat id>
   ```
4. Run `npm run public`. Because the webhook is already set up, KaspaGuard learns your conversation as soon as you write to the bot, and your replies (or button taps) act on the alert.

Until then the dashboard's phone panel simulates the owner, using the same code path.

## API

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/analyze` | `{ fromAddress, toAddress, amountKas, rule, vaultAddress }` → `{ txId, risk_score, decision, split_ratio, whatsapp_sent, instagram_url, reason, onChainContext }` |
| GET | `/api/tx-status/:txId` | `{ txId, decision, instagram_url, updated_at, … }` for polling |
| GET | `/api/txs` | Recent transfers (dashboard) |
| POST | `/api/webhooks/zernio` | Zernio events (signed), or `{ txId, reply }` from localhost |
| POST | `/api/test-instagram` | Publishes a test fraud alert. **This posts publicly.** |
| GET | `/api/alert-card/:txId.svg` | Fraud-card preview |
| GET | `/api/health` | Integration and webhook status (no secrets) |

```bash
curl -X POST localhost:3001/api/analyze -H 'content-type: application/json' -d '{
  "fromAddress": "kaspa:precqv0krj3r6uyyfa36ga7s0u9jct0v4wg8ctsfde2gkrsgwgw8jgxfzfc98",
  "toAddress":   "kaspa:qzdra7nerxq8w4ur23clxd5mzfsh79vn6pg0kaytjeq8w4ur23clxd5mzfsh7",
  "amountKas":   900000,
  "rule":        "Block anything over 100 KAS"
}'
# → BLOCK 100/100: "900000 KAS exceeds your 100 KAS limit, it drains 76% of the wallet,
#    and the recipient is a brand-new address with no history."
```

## Security

- **Signed webhooks.** Every Zernio event must carry a valid `X-Zernio-Signature` (HMAC-SHA256 of the raw body). Events are acknowledged within Zernio's 5-second window and deduplicated by event id.
- **Owner only.** Only the owner can APPROVE, FREEZE or PUBLISH. A message has to come from `ZERNIO_OWNER_PHONE` or the known owner conversation, and anything else is ignored.
- **Simulated replies stay local.** They're only accepted from localhost. Requests relayed through the tunnel are refused, so the public URL can't be used to approve transfers.
- **Secrets stay in `.env`**, which git ignores. The dashboard never receives keys.

## 60-second demo

1. "Here is my Kaspa wallet: 1.18M KAS, with live data from the Kaspa network."
2. **Known merchant.** 15 KAS → **ALLOW**. The recipient has 959 transactions of history.
3. **Savings split.** 30 KAS with "save 20%" → **SPLIT**, sending 24 KAS to the merchant and 6 KAS to the vault.
4. **Drainer attack.** 900,000 KAS to a fresh address → **BLOCK 100/100**, and the alert lands on the owner's phone.
5. Tap **PUBLISH**, then tap again. The fraud card goes to Instagram, and the link comes back in the chat and the incident log.
6. "Rules the owner writes in plain English, enforced against live chain data, with the final word on their phone."

## Project layout

```
server.js           Express app: Kaspa data layer, decision engine, Zernio, webhook auto-setup, routes
public/             Dashboard (index.html, styles.css, app.js); no build step
docs/dashboard.png  Screenshot
.env.example        Configuration template
```

> Demo software for a hackathon, not financial advice. State is in memory and resets on restart.
