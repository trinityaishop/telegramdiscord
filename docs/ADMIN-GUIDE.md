# Running the shop: the 5-minute guide

Everything is done in two places: the **admin panel** (web) and the bot's **/admin** command.
In Telegram, send `/admin` to the bot. It shows what needs you today and a button that opens the panel already signed in.

## Every day (about 2 minutes)
1. Send `/admin`. If it says "Nothing needs your attention", you are done.
2. Otherwise follow the list it shows: orders waiting, product requests, support tickets.
3. A summary also arrives by itself every morning at 08:00 (Bogotá).

## Add a product
Admin panel > **Product form**: SKU, kind, title, price. Then load stock in **Add keys** (one key per line).
- **Delivery time**: type e.g. "Within 1 hour". Buyers see it before paying. Leave empty for the default.
- **Pre-order**: tick it; buyers pay now and you release the orders when ready (**Pending deliveries**).
- **Supplied**: pick this for products bought from your supplier after payment; enter the supplier product id.
- **Free sample**: the one product new members can claim for free.

## Support
`/tickets` lists open tickets. Answer with `/reply NUMBER your answer`. The buyer gets it in their chat.

## Refunds
- Undelivered or failed orders refund to the buyer's balance automatically.
- Delivered order that does not work: panel > **Refund a delivered order**, tick confirm. This voids the key.

## Grow the community (set once, runs by itself)
- **Giveaways**: panel > Giveaways. Prize, winners, days, tick *Repeat automatically*. It is announced in the free channel and on Discord, drawn on time, and prizes go to balance.
- **What customers want**: buyers use `/request` and `/requests`. When you add the product, press **Added** and every voter is told.
- **Content calendar**: panel > schedule posts, many at once.
- **Campaign links**: one invite link per source (Reddit, YouTube...) to see what brings people.

## One-time setup (if not done)
`npm run check-setup` tells you exactly what is missing. Other commands:
`npm run set-webhook`, `npm run set-profile`, `npm run discord:register`, `npm run discord:setup`,
`npm run backup` (schedule it) and `npm run restore -- FILE --confirm`.

## If something looks wrong
Open `/api/health`. It reports 503 and messages the admins if the background worker stops or jobs pile up.
