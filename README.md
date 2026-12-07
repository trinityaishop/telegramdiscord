# Telegram Shop: automated digital-goods store

This shop sells license keys and courses through a Telegram bot. Customers top up a balance with **USDT (TRC-20)** or **BTC**, and everything after that is automatic: crediting the balance, the purchase, delivery, VIP channel access, VIP renewals and removals, low-stock alerts, and payment review.

## Architecture

```
 Telegram (bot, free channel, VIP channel)           NOWPayments
        │ webhook (secret token)                        │ IPN webhook (HMAC-SHA512)
        ▼                                               ▼
 ┌───────────────────────── Next.js on Vercel ─────────────────────────┐
 │ /api/telegram   bot: menu, deep links, VIP join gate, admin commands │
 │ /auth           one-time login link → signed session cookie          │
 │ /, /product, /wallet, /orders, /vip   storefront (server actions)    │
 │ /api/payments/webhook  verify sig → re-fetch from API → credit once  │
 │ /api/cron       VIP expiry/renewal, queue drain, ledger reconcile    │
 │ /api/health     queue backlog + DB reachability                      │
 └──────────────┬───────────────────────────────────────────────────────┘
                ▼
 Supabase Postgres: double-entry ledger, SQL functions, jobs outbox (RLS on, no public access)
```

**Rule:** money and stock only change inside SQL functions (`purchase_product`, `credit_topup`, `buy_vip`, `admin_credit`). Each runs in a single transaction and enqueues its side effects (Telegram messages, invite links, kicks) into `jobs` in that same transaction. The worker runs those jobs and retries them with backoff, so a crash can delay a delivery but never lose it.

### Data flows

| Flow | Path |
|---|---|
| Top-up | Bot button → `/auth` → `/wallet` → `createTopup` → NOWPayments invoice → webhook → signature check → **re-fetch from API** → `credit_topup` (idempotent) → `notify_topup` job |
| Purchase | `/product` → `buyProductAction` → `purchase_product` (lock key with SKIP LOCKED, debit, order, jobs) → inline worker → key sent to Telegram |
| Course | Same flow, but delivery is a **single-use, 24h** invite link to the course chat |
| VIP | `buy_vip` → `vip_activated` job → **join-request** link → bot approves only active members |
| VIP expiry | Cron → reminder 3 days before → auto-renew from balance → otherwise `expire_vip` → kick job (skipped if they renewed in the meantime) |
| Free channel | `/publish SKU` → product card with a deep link `t.me/bot?start=p_SKU` back into the shop |

## Growth engine (migration 0002)

| Lever | How it works | Admin control |
|---|---|---|
| Referrals | `t.me/bot?start=r_<id>`; referrer earns `referral_percent` of each friend top-up for `referral_days`. Only brand-new users can be attributed, and self-referrals are ignored | `/settings referral_percent 10` |
| Promoter codes | `?start=c_CODE`; first-touch attribution; report shows users, buyers, revenue and commission owed | `/promo add maria "Maria" 15` · `/promos 30` |
| Source tracking | `?start=src_tiktok`; funnel goes started → logged in → topped up → bought, with revenue per source | `/funnel 30` |
| Top-up bonus | Tier bonus (default +5% from $50, +10% from $100) credited atomically with the top-up | `/settings topup_bonus 50:5,100:10` |
| VIP pricing | VIP discount on every product, plus early-access drops (hidden from non-VIPs, purchase blocked in SQL) | `/drop SKU 24` · `/settings vip_discount_percent 10` |
| Bundles | `kind: bundle` with items; stock = scarcest item; one child order per unit, each delivered separately; charged once | `/product {…,"items":[…]}` |
| Also bought | Co-purchase ranking on product pages and right after checkout | automatic |
| Nudges | Unpaid invoice (1h), viewed but not bought (2h), win-back (+% bonus after N quiet days), restock ("notify me"), flash sale | `/settings marketing_cap_hours 24` |
| Flash sales | Sale price + countdown + free-channel post + nudge to recent viewers; reverts automatically | `/flash SKU 9.99 6` |
| Scheduled posts | Daily "deal of the day" (rotating), new drops, restocks, flash sales, 4–5★ reviews | `/settings daily_post_hour_utc 23` |
| Reviews | Rating request 24h after purchase; only the buyer can rate, once; 4–5★ auto-posted as "verified purchase"; comments go to admins | automatic |
| AI assistant | Free text in the bot gets an answer from Claude using the viewer's own catalog and prices, with buy buttons for real SKUs only; runs in the worker, rate-limited per day | `ANTHROPIC_API_KEY` · `/settings assistant_daily_limit 30` |

**Anti-spam rules (enforced in SQL):** at most one promo message per user per `marketing_cap_hours`. Each (user, kind, ref) is sent only once. Opted-out users (`/stop` or the 🔕 button) get nothing promotional. Restock alerts are exempt from the cap because the user asked for them.

## Store features (migration 0003)

Legitimate conversion and delivery features, built in our stack rather than copied:

| Feature | How it works | Admin control |
|---|---|---|
| CryptoBot deposits | Second payment rail via Crypto Pay (@CryptoBot), USDT, instant in-Telegram. Webhook HMAC-verified (SHA256-keyed). Sits behind the same `PaymentProvider` interface as NOWPayments; shown at checkout only when `CRYPTOBOT_API_TOKEN` is set | `.env` + point CryptoBot's webhook at `/api/payments/cryptobot/webhook` |
| Deposit guards | Per-user cooldown, daily top-up cap, and the existing open-invoice cap — defends against button-mashing and a compromised account draining through deposits | `TOPUP_COOLDOWN_SECS`, `TOPUP_DAILY_CAP_CENTS` |
| Underpay tolerance | A near-full **stablecoin** payment (≥ `UNDERPAY_TOLERANCE`, e.g. 98%) auto-credits the full invoice; anything less, or a volatile coin, still goes to review | `UNDERPAY_TOLERANCE` |
| Coupons | Percent-off codes, usage- and per-user-limited, with a minimum and optional expiry. Validated and redeemed **inside** `purchase_product` so the preview always matches the charge; stacks on top of sale/VIP price | `/coupon CODE PCT [maxUses] [minUSD] [days]` · `/coupons` |
| File products | New `file` product kind: a downloadable asset delivered through Telegram | `/product {"kind":"file",…}` then send the file with caption `/setfile SKU` |
| PDF watermark | File-product PDFs are stamped per buyer (`@handle · id · not for redistribution`) at delivery, so a leaked copy is traceable. Falls back to the raw file if it can't parse | `/setfile SKU` (add `nowm` to skip) |
| Free-sample lead magnet | A free product claimable **once per user**, gated on joining your free channel (checked live). Legitimate list-building — people opt in by joining your own channel | mark a product `free_sample`, set `FREE_SAMPLE_SKU` |
| Post-purchase upsell | ~2 min after a purchase, the bot suggests a complementary product (co-purchase ranked). Respects opt-out | automatic |

These came from reviewing a set of uploaded projects. The parts **not** included, by design: a stolen-card shop and a mass group-spam / account-abuse engine that were bundled alongside. This store sells only goods you own or are licensed to sell, to customers reached through channels you're allowed to post in.

## Design review

**Weak spots and how they're handled**
- *Telegram policy:* Telegram requires Stars for digital goods inside bots and Mini Apps. The bot doesn't take payment. Checkout and spending the balance happen on your website, and the bot only handles discovery, delivery and notifications. Keep a Stars checkout ready as a backup in case Telegram objects anyway.
- *Webhook spoofing or replay:* the HMAC is checked **and** the payment is re-fetched from the NOWPayments API. The amount must match the invoice exactly. Duplicate webhooks are no-ops.
- *Double charge or oversell:* idempotency keys plus `SELECT … FOR UPDATE SKIP LOCKED` plus `CHECK (balance >= 0)`.
- *Real money in odd states:* partial payments, amount mismatches and a second payment on an already credited invoice go to **review** with an admin alert, and are never silently credited or dropped. Admins resolve them with `/credit`.
- *Key leakage:* keys are stored AES-256-GCM encrypted, deduplicated with a keyed HMAC, only revealed on request to the order's owner, and the admin's upload message is deleted after loading.
- *Forwarded links:* VIP is decided at join time, and course links are single use.

**Alternatives considered**
1. *Hosted processor behind an interface (chosen).* Ships fastest. Swap later via `PaymentProvider`.
2. *Self-hosted BTCPay plus your own TRC-20 watcher.* No fees, but you run nodes and chain reorg handling. Implement `PaymentProvider` to switch.
3. *Crypto Pay inside Telegram.* Rejected because of the Stars rule.

For the queue, a Postgres outbox was chosen over Redis or QStash: one less system, and the side effect commits atomically with the money movement. At hundreds of orders a day this has plenty of headroom.

## Setup (about 30 minutes)

1. **Bot:** in @BotFather, run `/newbot` and note the token and username.
2. **Channels:** create a public **free** channel and a private **VIP** channel. Add the bot as admin to both. The VIP channel needs *Invite users* and *Ban users*. For each course, create a private group or channel with the bot as admin, and use its id as `course_chat_id`. Get ids by forwarding a post to @userinfobot.
3. **Supabase:** create a project, then run `DATABASE_URL=… npm run migrate -- --seed`.
4. **NOWPayments:** create an account, set an API key and IPN secret, and enable **BTC** and **USDTTRC20** with your payout wallets. Test first with the sandbox URL.
5. **Vercel:** import the repo and set every variable from `.env.example`. Generate secrets with `openssl rand -base64 32`. The `*/5` cron requires Vercel **Pro**. On Hobby, point an external cron service (for example cron-job.org) at `/api/cron` with header `Authorization: Bearer $CRON_SECRET`.
6. Run `npm run set-webhook` with the same env.
7. In the bot: `/admin`, then `/product {…}`, `/addkeys SKU` (or send a .txt with that caption), then `/publish SKU`.

## Operations

- **Logs:** JSON lines with `event`, `traceId`, `userId`, `durationMs`. Key events: `payment.credited`, `payment.review`, `order.created`, `deliver.done`, `job.failed`, `ledger.drift` (should never appear).
- **Alerts to admins in Telegram:** low stock, payments needing review, dead jobs.
- **Health:** `/api/health` returns 503 if jobs are stuck for more than 5 minutes or the DB is unreachable. Point an uptime monitor at it.
- **Bot stats:** `/stats` shows the last 24h of sales, top-ups, active VIPs, payments in review and dead jobs.

## Tests

`npm test` runs 108 tests on a real Postgres engine (PGlite) with the production migrations. They cover purchases and idempotency, last-key races, rollback on insufficient funds, ledger reconciliation, webhook signature, spoofing, mismatch and duplicate cases, VIP renew/expire/kick races, worker retry and dead-letter handling, sessions, login-token replay, open redirects and encryption tampering, plus every growth feature: pricing and early access, bundles, bonuses, referral and attribution rules, nudge caps, opt-out and dedupe, restock, flash sales, reviews, channel posts and the assistant (with a fake LLM). Both migrations were also applied to a real PostgreSQL 17 server, and the full storefront was run against it.

## Legal

Holding customer balances funded with crypto can be regulated depending on where you operate. Check with a local lawyer before launch. This code is not legal advice.
