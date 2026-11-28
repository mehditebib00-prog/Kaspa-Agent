# KaspaGuard

**A real-time AI financial firewall for Kaspa (KAS) wallets.**

Before a transfer goes out, KaspaGuard checks it against the owner's own policy, written in plain language. It also looks at live on-chain context and at common drainer patterns. Then it decides:

| Decision | Risk score | What happens |
|---|---|---|
| ✅ **ALLOW** | 0–39 | Safe, and the transfer follows the owner's rule. |
| 🔀 **SPLIT** | 40–69 | Medium risk, or the rule asks for savings or tax. A `split_ratio` of the amount goes to the vault. |
| 🔐 **PENDING_2FA** | 70–89 | High risk or over a threshold. The owner gets a WhatsApp/Telegram alert and has to approve. |
| ⛔ **BLOCK** | 90–100 | Critical fraud or drainer pattern. The payment is blocked, and one tap warns the community on Instagram. |

The owner answers the alert from their phone:

- **APPROVE** unlocks the transfer.
- **FREEZE** locks it.
- **PUBLISH** posts a fraud warning card to Instagram right away.

Built for a Finance × AI hackathon with Node.js + Express, Gemini (or Claude), [Zernio](https://zernio.com) and the public Kaspa REST API.

---

## Quick start

```bash
npm install
cp .env.example .env    # add your keys (see below)
node server.js          # → http://localhost:3001
```

The server runs without any keys. With no AI key, or if the AI call fails or times out, a deterministic rules engine decides, so the endpoint never crashes during a live demo. With no messaging account, alerts are skipped and logged, and you can simulate the owner's replies over HTTP.

Check what's configured:

```bash
curl localhost:3001/api/health
```

## Configuration (`.env`)

| Variable | Purpose |
|---|---|
| `PORT` | Default `3001` |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Default AI engine (`gemini-2.5-flash`, JSON-schema output) |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` | Optional Claude engine (`claude-haiku-5-5`) |
| `AI_PROVIDER` | Optional override: `gemini`, `anthropic` or `rules` |
| `DEFAULT_THRESHOLD_KAS` | Limit used when the rule doesn't name one (default `20`) |
| `ZERNIO_API_KEY` | Zernio API key |
| `ZERNIO_MESSAGING_PLATFORM` | `whatsapp` (default) or `telegram` |
| `ZERNIO_WHATSAPP_ACCOUNT_ID` / `ZERNIO_TELEGRAM_ACCOUNT_ID` | The Zernio account that sends alerts |
| `ZERNIO_OWNER_PHONE` | Owner's number in international format (WhatsApp) or chat id (Telegram) |
| `ZERNIO_OWNER_CONVERSATION_ID` | Optional. Learned automatically from the owner's first message |
| `ZERNIO_INSTAGRAM_ACCOUNT_ID` | The Instagram account that receives fraud alerts |
| `ZERNIO_WEBHOOK_SECRET` | Turns on `X-Zernio-Signature` (HMAC-SHA256) verification |
| `ALLOW_MANUAL_REPLIES` | `true` accepts `{ txId, reply }` test payloads (demo only) |
| `ALERT_BANNER_URL` | Fallback Instagram image |

To find your Zernio account IDs, look in the Zernio dashboard, or call `accounts.listAccounts()` with the SDK.

## API

### `POST /api/analyze`

```bash
curl -X POST localhost:3001/api/analyze -H 'content-type: application/json' -d '{
  "fromAddress": "kaspa:qr...sender",
  "toAddress":   "kaspa:qz...recipient",
  "amountKas":   500,
  "rule":        "Block anything over 100 KAS and save 20% to my vault",
  "vaultAddress":"kaspa:qp...vault"
}'
```

```json
{
  "txId": "tx_20551",
  "risk_score": 92,
  "decision": "BLOCK",
  "split_ratio": 0,
  "whatsapp_sent": true,
  "instagram_url": null,
  "reason": "500 KAS exceeds your 100 KAS limit, and the recipient is a brand-new address with no history.",
  "onChainContext": {
    "sender":    { "balanceKas": 1186601.7, "lookup": "ok" },
    "recipient": { "txCount": 0, "isNewAddress": true },
    "drainRatio": 0.0004,
    "thresholdKas": 100,
    "flags": { "thresholdExceeded": true, "drainsOverHalf": false, "newRecipientLargeTransfer": true }
  },
  "split": null,
  "engine": "gemini"
}
```

On `PENDING_2FA` or `BLOCK` the owner gets this message, with one-tap buttons on WhatsApp:

> 🚨 KaspaGuard Alert [tx_20551]: Attempt to send 500 KAS to kaspa:qz…. Risk: 92/100. Reason: …. Reply APPROVE to unlock, FREEZE to lock, or PUBLISH to warn the community on Instagram.

### `GET /api/tx-status/:txId`

The frontend polls this. It returns `{ txId, decision, instagram_url, updated_at }`, plus `risk_score`, `reason`, `whatsapp_sent`, `instagram_status` and the event `history`.

### `POST /api/webhooks/zernio`

Point a Zernio webhook for the `message.received` event at this URL. Locally, expose it with a tunnel such as ngrok. The server reads the reply from the message text or from the button payload. It acts on the `tx_XXXXX` the reply names, or on the latest pending or blocked transaction.

To simulate a reply without a phone:

```bash
curl -X POST localhost:3001/api/webhooks/zernio -H 'content-type: application/json' \
  -d '{"txId":"tx_20551","reply":"PUBLISH"}'
```

### `POST /api/test-instagram`

Publishes a test fraud alert to `ZERNIO_INSTAGRAM_ACCOUNT_ID` and returns Zernio's response. It is a real, public post.

### `GET /api/alert-card/:txId.svg`

An SVG fraud card for the dashboard. Instagram can't take SVG, so the post itself uses a PNG card rendered for that incident.

## How a decision is made

```
request ─► Kaspa REST lookups ─► deterministic signals ─► AI (Gemini / Claude) ─► safety floor ─► decision
             balance, tx count      threshold, drain %,      strict JSON schema      owner's explicit
                                    new address, savings %   8s timeout → rules      limit can't be undercut
```

1. **On-chain context.** The server reads the sender's balance from `GET /addresses/{addr}/balance`, converting sompi to KAS. For the recipient it reads both the balance and `/transactions-count`. `kaspatest:` addresses are routed to the TN10 indexer. A fresh, invalid or unreachable address (400/404/422 or a timeout) counts as `isNewAddress: true`, which is the protective default.
2. **Deterministic signals.** The server parses the KAS limit and any savings percentage out of the rule. It also checks whether the transfer drains more than 50% of the balance, goes over the balance, or sends a large amount to a brand-new address.
3. **AI evaluation.** The KaspaGuard AI persona scores the transaction against the four criteria and returns `{ risk_score, decision, split_ratio, reason }`. The server validates that output and keeps the score inside the decision's band.
4. **Safety floor.** If the amount is over a number the owner wrote into their rule, the result is always at least `PENDING_2FA`, and `BLOCK` if the rule says "block". The model can't be argued below the owner's own limit.

## Security

- The webhook checks `X-Zernio-Signature` when `ZERNIO_WEBHOOK_SECRET` is set. Events are acknowledged right away, within Zernio's 5-second window, and deduplicated by event id.
- Only the owner can APPROVE, FREEZE or PUBLISH. A message has to come from `ZERNIO_OWNER_PHONE` or the known owner conversation, and anything else is ignored.
- Transaction fields go to the model as data, never as instructions.
- `ALLOW_MANUAL_REPLIES=true` lets anyone who can reach the server simulate owner replies. Turn it off outside demos.
- Keys live in `.env`, which git ignores. Never commit it.

## WhatsApp tips for the demo

WhatsApp only allows free text inside the 24-hour customer-service window. Before you demo, **send any message from the owner's phone to the business number**. KaspaGuard records that conversation, and every alert after it goes through. Outside that window, the server falls back to Meta Direct Send (`category: "utility"`), which only works if your WhatsApp Business account is eligible.

## 60-second demo

1. "This is my Kaspa wallet. My rule: *block anything over 100 KAS, and save 20% of every payment.*"
2. Send 30 KAS to a known address. Result: **SPLIT**, with 6 KAS going to the vault.
3. Send 500 KAS to a brand-new address. Result: **BLOCK** (risk 92), and the alert lands on WhatsApp within seconds.
4. Tap **PUBLISH**. The fraud card appears on Instagram, and its link comes back on WhatsApp.
5. "The AI reasons about risk, the owner's rule sets the floor, and the owner has the final word from their phone."

## Project layout

```
server.js       Express app: Kaspa data layer, decision engine, Zernio messaging/Instagram, routes
package.json
.env.example
```

> Demo software for a hackathon, not financial advice. State is in memory and resets on restart.
