# KaspaGuard

**A pre-transaction AI financial firewall for Kaspa (KAS) wallets.**

KaspaGuard inspects a transfer **before it is signed and broadcast**. It looks at live Kaspa on-chain data, applies hard deterministic security rules, lets an AI model add context (optionally), and then decides:

| Decision | What happens |
|---|---|
| ✅ **ALLOW** | Within policy. The wallet may sign and broadcast. |
| 🔀 **SPLIT** | The owner's savings rule, or medium risk with a vault: part of the amount goes to the vault. |
| 🔐 **PENDING_2FA** | Held. The owner gets a Zernio alert (Telegram/WhatsApp) and must **APPROVE** or **FREEZE**. |
| ⛔ **BLOCK** | Held by a critical rule. It can't be approved from chat. The owner can **PUBLISH** a community alert to Instagram. |

> KaspaGuard never holds keys and never moves funds. It cannot reverse a transaction that is already on-chain: it protects **before** execution.

![KaspaGuard dashboard](docs/dashboard.png)

---

## Quick start

```bash
npm install
cp .env.example .env      # set ZERNIO_API_KEY, ZERNIO_INSTAGRAM_ACCOUNT_ID
node server.js            # http://localhost:3001  (dashboard)
npm run public            # + public tunnel and automatic, signed Zernio webhook
npm test                  # 33 tests
```

With `DEMO_MODE=true`, the dashboard offers four deterministic scenarios:

| Scenario | Transfer | Expected |
|---|---|---|
| SAFE | 10 KAS → merchant with 842 transactions | **ALLOW** (5) |
| SAVINGS | 15 KAS, rule "Save 20% of every payment to my vault" | **SPLIT** (12 KAS + 3 KAS to the vault) |
| MEDIUM | 25 KAS → address with 3 transactions | **PENDING_2FA** (70) |
| CRITICAL | 85 KAS of a 125 KAS wallet → brand-new address | **BLOCK** (95) |

Then on CRITICAL, tap **PUBLISH** to send the Instagram community alert.

## Architecture

```
                Transaction
                     │
                     ▼
              Input validation        address checksum, network, amount, rule
                     │
                     ▼
            Kaspa data (REST API)     balance, recipient tx count (or demo fixtures)
                     │
                     ▼
            Deterministic rules       drain tiers, new recipient, thresholds, owner policy → hard floor
                     │
                     ▼
               AI risk layer          optional Gemini / Claude, advisory only
                     │
                     ▼
           Final decision engine      floor + AI + policy → explainable decision
                     │
         ┌───────────┼───────────┐
         ▼           ▼           ▼
       ALLOW        2FA         BLOCK
         │           │           │
      continue    Zernio      community
                  approval      alert
```

```
server.js                    HTTP routes, wiring, public mode
src/validation.js            input validation
src/kaspa-address.js         Kaspa address checksum (CashAddr polymod)
src/kaspa.js                 Kaspa REST data layer (+ demo fixtures)
src/risk/deterministic.js    deterministic risk engine (pure)
src/risk/models.js           RiskModel: GeminiRiskModel, ClaudeRiskModel
src/risk/decision.js         final decision engine (pure)
src/state.js                 transaction store + state machine
src/firewall.js              orchestration: analyze, owner commands, publish
src/providers/zernio.js      NotificationProvider / SocialProvider over Zernio, webhook sync
src/providers/simulated.js   simulated providers (demo, clearly labeled)
src/card.js                  fraud card: SVG → PNG locally, caption
src/security.js              rate limiting, signature check, localhost guard
src/log.js                   structured logs with secret redaction
public/                      dashboard (no build step)
test/                        node:test suites
```

## How risk is scored

### Deterministic engine (always runs, sets the floor)

| Check | Rule | Effect |
|---|---|---|
| Balance drain | amount / sender balance > 50% / 75% / 90% | > 50%: PENDING_2FA. > 90%: **BLOCK** |
| Exceeds balance | amount > balance | PENDING_2FA |
| New recipient | 0 transactions, or history unverifiable | risk points; combined with amount or drain below |
| Limited history | fewer than `LIMITED_HISTORY_TX` transactions | risk points |
| Amount | ≥ `DEFAULT_HIGH_RISK_THRESHOLD_KAS` (20), or over the owner's own limit | PENDING_2FA |
| Critical amount | ≥ `DEFAULT_CRITICAL_RISK_THRESHOLD_KAS` (100) | PENDING_2FA |
| Owner block rule | "Block anything over X KAS", exceeded | **BLOCK** |
| Drainer pattern | new or unverified recipient **and** drain > 50% | **BLOCK** |
| New recipient + critical amount | | **BLOCK** |
| Savings rule | "Save 20% …" | SPLIT |

Each finding carries a severity and points. The score is 5 + points, then clamped into the decision's band (ALLOW 0–39 · SPLIT ≤ 69 · PENDING_2FA 70–89 · BLOCK 90–100). Unverifiable data is treated conservatively, never as safe.

### AI layer (optional, advisory)

Set `GEMINI_API_KEY` to use Gemini (the default model is `gemini-2.5-flash` with JSON-schema output), or `ANTHROPIC_API_KEY` to use Claude. The model receives the facts that were actually looked up, plus the deterministic findings. Its prompt states that it is a security analysis component, **not** the final authority. It must not invent chain facts, claim on-chain blocks or reversals, or override the rules. Unavailable data has to be stated as uncertain.

The output is validated strictly (integer score 0–100, an allowed decision value, a non-empty reason). A timeout, an API error or malformed JSON means **no AI result**: nothing is patched into a fake answer. The rules decide alone, and the transaction shows `engine: rules-fallback`.

### Final decision engine

1. The final decision is **never less severe** than the deterministic floor. If the AI says ALLOW on a critical drain, the result is still BLOCK.
2. The AI can **escalate**, at most to PENDING_2FA. An AI-only BLOCK becomes owner review, because BLOCK requires a deterministic critical finding.
3. The AI can propose SPLIT only when a vault exists.
4. Score = 0.6 × deterministic + 0.4 × AI (or deterministic only), clamped to the final band. It never drops below the deterministic score for the same decision.
5. The response explains itself: `risk_score`, `deterministic_risk_score`, `ai_risk_score`, `decision_basis` and `factors[]`.

## Zernio integration

The rest of KaspaGuard talks only to two interfaces:

- **`NotificationProvider`**: `sendOwnerAlert`, `sendOwnerConfirmation`, `isFromOwner`. The Zernio implementation uses `messages.sendInboxMessage` / `createInboxConversation`. Alerts carry reply buttons whose payloads include the transaction id.
- **`SocialProvider`**: `publishFraudAlert`. The fraud card is rendered **locally** (SVG → PNG with resvg), uploaded through `media.getMediaPresignedUrl`, and published with `posts.createPost` (`publishNow`). `ALERT_BANNER_URL` is only a last resort.

When a channel isn't connected and `DEMO_MODE=true`, the simulated providers record the conversation for the dashboard and label everything as *simulated*. They never pretend a message was delivered.

Owner alert format:

```
🚨 KaspaGuard Alert

Transaction: tx_12345
Attempt: 85 KAS
Recipient: kaspatest:…
Risk: 95/100
Decision: BLOCK
Reason: Held before broadcast: new recipient would receive 68% of available balance …

Reply:
APPROVE tx_12345
FREEZE tx_12345
PUBLISH tx_12345
```

## Telegram fraud desk → Instagram

When a transfer is flagged (**risk ≥ 70, PENDING_2FA or BLOCK**), KaspaGuard posts to the Telegram group/channel connected in Zernio (`ZERNIO_TELEGRAM_ACCOUNT_ID`, e.g. through @LateScheduleBot):

```
⚠️ Possible fraud: tx_12345

Recipient: kaspatest:qze4m0…
Amount: 85 KAS
Risk: 95/100 · BLOCKED before broadcast
Reason: Held before broadcast: new recipient would receive 68% of available balance …

This address/transaction may be fraud.
Should I post a fraud warning on Instagram?

Reply to this message with yes or no.
You can add a note, e.g. "yes, note: reported by several users".
```

**Reply in the group.** Reply *to the alert message*: bots in groups only see replies addressed to them. Your message arrives as `message.received` on `POST /api/webhooks/zernio`. It is interpreted into `{ should_post, custom_note }`:

- **AI** (Gemini when `GEMINI_API_KEY` is set, or Claude) with a strict schema (`intent: yes | no | unclear`). The prompt treats the reply as untrusted data and asks for a neutral, factual note.
- **Deterministic fallback** when there's no key, the AI errors, or it times out. Any negation wins ("don't post" means no), and the note is taken after "note:" or from quotes.
- **unclear** gets "please reply yes or no". KaspaGuard never posts on an ambiguous answer.

**yes:** the caption includes the recipient, risk score, reason and your note. It is published to Instagram (`publishNow: true`) with the locally rendered card. `instagram_url` appears on `/api/tx-status/:txId`, and the confirmation (plus the permalink once Meta returns it) is posted back to Telegram.
**no:** nothing is posted, and the decline is confirmed in Telegram.

**Binding a reply to a transaction:** a `tx_12345` in the text, or Telegram reply-to (`quotedMessageId` matched to the alert's Telegram message id), or the single open alert. With several open alerts, KaspaGuard asks which one.

**Safety:**
- Group events must come from `ZERNIO_TELEGRAM_ACCOUNT_ID`. `TELEGRAM_ALLOWED_SENDERS` optionally restricts who can decide.
- Notes are stripped of links, phone numbers and markup, and capped at 200 characters.
- A second "yes" never creates a second post.
- `APPROVE tx_…` and `FREEZE tx_…` also work in the group, for PENDING_2FA transfers.

`/api/tx-status/:txId` adds `instagram_decision` (`ASKED` / `APPROVED` / `DECLINED`), `instagram_note` and `telegram_alert_sent`.

Test without Telegram (localhost only):

```bash
curl -s -X POST localhost:3001/api/webhooks/zernio -H 'content-type: application/json'   -d '{"txId":"tx_12345","replyText":"yes, note: reported by several users"}'
# → { should_post: true, custom_note: "reported by several users", status: "PUBLISHED", instagram_url: … }
curl -s -X POST localhost:3001/api/webhooks/zernio -H 'content-type: application/json'   -d '{"txId":"tx_67890","replyText":"no, not this one"}'
# → { should_post: false } and instagram_decision: "DECLINED" on /api/tx-status
```

## Webhook and approval security

- **Signed webhooks:** `X-Zernio-Signature` (HMAC-SHA256 of the raw body) is verified in constant time. Outside demo mode, an unconfigured secret means every event is rejected (503). `npm run public` generates the secret, stores it in `.env`, and registers it with Zernio.
- **Shape checks:** event, message, conversation id and text length are validated. Suspicious requests are logged (`webhook.suspicious`).
- **Owner only:** commands are accepted only from `ZERNIO_OWNER_PHONE` or the learned owner conversation.
- **Commands:** only `APPROVE`, `FREEZE` and `PUBLISH`. Unknown or conflicting text is rejected with help text.
- **Bound to one transaction:** a `tx_12345` in the reply (or button payload) selects the transaction. A bare `APPROVE` works only if exactly one transaction is eligible. With several, KaspaGuard asks for the id instead of guessing.
- **BLOCK can't be approved from chat.**
- **Simulated replies are local only.** `{ txId, reply }` with `X-KaspaGuard-Simulated: 1` is accepted only from localhost and never through the tunnel. `/api/test-instagram` is also localhost only.
- **Rate limits:** analyze 30/min, webhook 120/min, test-instagram 3 per 10 minutes.

### State machine

```
ANALYZING ──► ALLOWED (final)
          ├─► AWAITING_OWNER ──APPROVE──► ALLOWED (final)
          │                  └─FREEZE / PUBLISH──► FROZEN ──PUBLISH──► PUBLISHING ──► PUBLISHED (final)
          ├─► BLOCKED ──PUBLISH──► PUBLISHING ──► PUBLISH_FAILED ──PUBLISH (retry)──► PUBLISHING
          └─► FAILED (final)
```

Any other transition throws. A finalized transaction never goes back to an earlier state.

### Duplicate publications

`PUBLISH` on a `PUBLISHED` transaction returns the existing post (`duplicate: true`). On a `PUBLISHING` one it returns "in progress". Zernio event ids and message ids are deduplicated in memory, so webhook retries are ignored.

## Demo mode

`DEMO_MODE=true`:

- Scenario addresses are checksum-valid **kaspatest** addresses served from fixtures (`KASPA_MOCK`). Any other address uses the live Kaspa API (mainnet or TN10).
- Simulated owner replies from the dashboard (localhost) are allowed.
- Disconnected channels are simulated and labeled as such. Instagram is real if it's configured.
- The UI shows **DEMO / TESTNET**. KaspaGuard never needs or uses a private key.

## Environment variables

See `.env.example`. The main ones:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 3001 | |
| `DEMO_MODE` | false | Demo scenarios, simulated replies and channels |
| `KASPA_MOCK` | = DEMO_MODE | Serve fixture addresses locally |
| `DEFAULT_HIGH_RISK_THRESHOLD_KAS` | 20 | Owner review above this amount |
| `DEFAULT_CRITICAL_RISK_THRESHOLD_KAS` | 100 | Critical amount |
| `DRAIN_WARN_RATIO` / `DRAIN_HIGH_RATIO` / `DRAIN_CRITICAL_RATIO` | 0.5 / 0.75 / 0.9 | Drain tiers |
| `LIMITED_HISTORY_TX` | 5 | "Limited history" cut-off |
| `MAX_AMOUNT_KAS` / `MAX_RULE_LENGTH` | 28.7B / 500 | Input bounds |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | | Gemini risk model (default when set) |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | | Optional Claude risk model |
| `AI_PROVIDER` | auto | `gemini` · `anthropic` · `rules` |
| `AI_TIMEOUT_MS` | 8000 | AI timeout, after which the rules decide |
| `ZERNIO_API_KEY` | | Zernio |
| `ZERNIO_MESSAGING_PLATFORM` | telegram | `telegram` or `whatsapp` |
| `ZERNIO_TELEGRAM_ACCOUNT_ID` | | Telegram group/channel for fraud alerts and the Instagram decision |
| `TELEGRAM_ALLOWED_SENDERS` | (anyone in the group) | Comma-separated Telegram ids/usernames allowed to decide |
| `ZERNIO_WHATSAPP_ACCOUNT_ID` | | Optional WhatsApp owner channel |
| `ZERNIO_OWNER_PHONE` | | Owner chat id or phone |
| `ZERNIO_INSTAGRAM_ACCOUNT_ID` | | Community alerts |
| `ZERNIO_WEBHOOK_SECRET` | auto | Webhook signing secret |
| `ALLOW_MANUAL_REPLIES` | = DEMO_MODE | Simulated replies (localhost only) |
| `PUBLIC_TUNNEL`, `TUNNEL_SUBDOMAIN` | | Public mode |
| `KASPA_API_URL`, `KASPA_TESTNET_API_URL`, `KASPA_TIMEOUT_MS` | | Kaspa REST |

## Full demo with curl

```bash
# 0. health + scenarios
curl -s localhost:3001/api/health
curl -s localhost:3001/api/demo/scenarios > scenarios.json

# 1. SAFE → ALLOW
node -e "console.log(JSON.stringify(require('./scenarios.json').scenarios[0].input))" | \
  curl -s -X POST localhost:3001/api/analyze -H 'content-type: application/json' --data @-

# 2. MEDIUM → PENDING_2FA, then approve it (simulated owner reply)
node -e "console.log(JSON.stringify(require('./scenarios.json').scenarios[2].input))" | \
  curl -s -X POST localhost:3001/api/analyze -H 'content-type: application/json' --data @-
curl -s -X POST localhost:3001/api/webhooks/zernio -H 'content-type: application/json' \
  -H 'x-kaspaguard-simulated: 1' -d '{"txId":"tx_XXXXX","reply":"APPROVE"}'

# 3. CRITICAL → BLOCK, poll status, publish community alert (twice: second is a no-op)
node -e "console.log(JSON.stringify(require('./scenarios.json').scenarios[3].input))" | \
  curl -s -X POST localhost:3001/api/analyze -H 'content-type: application/json' --data @-
curl -s localhost:3001/api/tx-status/tx_YYYYY
curl -s -X POST localhost:3001/api/webhooks/zernio -H 'content-type: application/json' \
  -H 'x-kaspaguard-simulated: 1' -d '{"txId":"tx_YYYYY","reply":"PUBLISH"}'
curl -s -X POST localhost:3001/api/webhooks/zernio -H 'content-type: application/json' \
  -H 'x-kaspaguard-simulated: 1' -d '{"txId":"tx_YYYYY","reply":"PUBLISH"}'   # → duplicate: true

# 4. the generated card
curl -s localhost:3001/api/alert-card/tx_YYYYY.png -o card.png

# 5. Instagram integration check (posts publicly; localhost only)
curl -s -X POST localhost:3001/api/test-instagram
```

## Limitations

- State is in memory: restarting clears transactions, and with them the pending approvals.
- KaspaGuard decides; it doesn't sign. A wallet must call `/api/analyze` before signing and respect the decision. KaspaGuard can't stop a wallet that ignores it.
- Recipient risk comes from transaction count and history only. There is no reputation or blocklist feed yet.
- The localtunnel URL changes on every run; the webhook is re-pointed automatically. For production, use a stable host.
- Rate limits are per process. Owner identity relies on Zernio's sender data plus the learned conversation.
- WhatsApp needs the 24-hour window, or Direct Send eligibility, for free-text alerts. Telegram needs the owner to message the bot first.

> Hackathon software, not financial advice.
