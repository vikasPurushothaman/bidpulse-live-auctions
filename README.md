# BidPulse: AI-powered live auction house

Sellers list items, bidders compete live, and AI helps with listings, commentary and fraud checks.

| For | What you can do |
|---|---|
| Sellers | Turn photos into a listing with AI, schedule an auction, watch bids live, see sales and payouts |
| Bidders | Join many live auctions, bid by hand or with a secret max bid, pay with a saved test card |
| Admins | Review fraud alerts with reasons, cancel bids, suspend accounts |

**Measured results** (one laptop; details under [Load test](#load-test) and [Fraud test](#fraud-test)):

| Check | Result |
|---|---|
| 200 bidders on one auction, two servers | 9,592 bids sent, 0 lost, one correct winner, correct final price |
| Answer time in that test | 12 ms for half of the bids, 198 ms or less for 99% |
| One server killed during the auction | 0 bids lost |
| Fraud test on new data (8 runs) | 50 of 80 shills caught, 6 false alarms among about 320 honest bidders |

Start with [Start](#start), then [See it work](#see-it-work). The design is in [docs/HLD.md](docs/HLD.md) (the big picture) and [docs/LLD.md](docs/LLD.md) (the details). The reasons behind each choice are in [DECISIONS.md](DECISIONS.md). How I went from the system design to the phases is in [APPROACH.md](APPROACH.md).

## Start

You need Docker with Compose. No keys or `.env` file are required.

```bash
docker compose up --build
```

- Web app: http://localhost
- Email inbox (Mailpit): http://localhost:8025

If port 80 is busy, copy `.env.example` to `.env` and change `HTTP_PORT`.

## AI key (optional)

Without a key, the listing assistant returns a fixed example draft and says so, and the auctioneer uses ready-made lines. For real AI:

1. Get a free key at https://aistudio.google.com/apikey
2. Copy `.env.example` to `.env`, and put the key after `GEMINI_API_KEY=`
3. Run `docker compose up` again

`AI_PROVIDER` can also be `groq` or `ollama`. Free-tier photos may be used by the provider to improve its products, so do not upload anything private. Ollama keeps photos on your machine.

## Demo accounts

The login page has one-click buttons for most of them. The password for every account is `demo1234`.

| Role | Email |
|---|---|
| Seller | seller@demo.com, seller2@demo.com |
| Bidder | bidder@demo.com, bidder2@demo.com, bidder3@demo.com |
| Admin | admin@demo.com |

## How it fits together

```mermaid
flowchart LR
  B[Browser] --> N[nginx]
  N --> W[app: React files]
  N --> A1[api1]
  N --> A2[api2]
  A1 & A2 --> P[(Postgres: bids, prices, winners, payments)]
  A1 <--> R[(Redis: live messages, locks, job queue)]
  A2 <--> R
  A1 & A2 -.-> G[Gemini: words only]
  K[worker] --> P
  K <--> R
  K --> M[Mailpit: test inbox]
  K -.-> S[Stripe test mode, optional]
```

- **nginx** takes turns between two identical API servers, and uses the other one if one stops.
- **Postgres** decides everything important: the order of bids, prices, end times and winners.
- **Redis** passes live updates between the two servers. Bids stay correct without it.
- **worker** charges winners and sends emails after an auction.
- **migrate** (not shown) creates tables and demo data once, before the servers start.

| Folder | Contents |
|---|---|
| `app/` | Web app for sellers, bidders and admins (React, Vite, TypeScript) |
| `backend/` | API, bid engine, AI, fraud detection, worker, bots and tests (Node 20, TypeScript, Express, Socket.IO) |
| `automation/` | What happens after an auction |
| `docs/` | High-level and low-level design |
| `nginx/`, `results/` | Load balancer settings, and saved test results |

## Bidding rules

- **Steps:** below $1,000 the next bid is at least $50 higher; from $1,000 it is $100, from $5,000 $250, from $20,000 $500.
- **Max bid:** the system bids for you, up to your secret limit. Price = the lower of the top max and the second max plus one step. Equal max bids: the earlier one leads.
- **Late bids:** a bid with less than 30 seconds left moves the end to 30 seconds from now, up to 5 minutes past the planned end.
- **Reserve:** the item is not sold below it. Bidders only see whether it is met.
- **Cancelled bid (admin):** price and leader are worked out again from the remaining bids. That bidder's max bid is removed too.

Change the steps and late-bid settings in `.env` (see `.env.example`).

## Listing assistant

1. The browser makes 1 to 5 photos smaller, which also removes hidden data such as the location, and uploads them.
2. The AI returns JSON: title, description, category, condition, brand and details. There is no price field.
3. Zod checks it. A bad answer goes back to the AI with the reason, up to three tries in 50 seconds. If all fail, the seller fills in the form.
4. Code finds up to 6 similar items in `backend/data/sold-items.csv` (300 made-up sales): same category and condition first, closest words and brand on top.
5. Code calculates the middle price, the range and a start at 60% of the middle price. It warns when prices are far apart, and suggests nothing with fewer than 3 matches.
6. The seller can change everything before publishing.

## AI auctioneer

A live commentator in the auction room: new bids, extra time, "Going once" (15 seconds left), "Going twice" (7 seconds left), and sold or not sold.

1. It only hears about changes that the database has already saved.
2. A short lock in Redis decides which server speaks, so no line appears twice.
3. The AI gets the item, the price and the leader, and writes one line.
4. Code checks every number, name and claim in that line. A wrong or slow line (over 3 seconds) is replaced by a ready-made one.
5. Lines written by AI have an "AI" label.

It speaks about bids at most every 4 seconds per auction, and uses at most 10 AI lines a minute in total, to stay inside free limits. Change this in `.env`.

## Fraud detection

It looks for shill bidders: people who bid only to push the price up for the seller. The check runs in the background after bids are saved, at most every 5 seconds per auction. Each clue gives points, and 50 points make an alert for the admin:

| Clue | Points |
|---|---|
| Same browser as the seller | 45 |
| Same network as the seller | 25 |
| Bids mostly on one seller's items (3 or more auctions) | 25, or 30 from 4 auctions |
| Stops close to the secret reserve price, more than once | 25 |
| Pushes the price up but rarely wins | 20 |
| Pushes another bidder's secret max bid and stops just under it | 15 |
| Same browser / network as another bidder in the auction | 15 / 10 |
| Account less than 7 days old | 10 |
| Many of the smallest possible raises | 10 |

No single clue is enough, and nothing happens automatically. The admin sees every reason, looks at the bidder's history, and can cancel bids or suspend the account. Suspending also removes that person's bids from live auctions. Finished sales are not changed.

Browsers and networks are saved only as a keyed hash. Private addresses are ignored, so on your own machine only the browser clue can appear.

## Payments and emails

Test money only. Bidders save a card once, on the "Payments" page, before they can bid.

1. When an auction is sold, the payment is saved in the same database transaction that closes the auction.
2. The `worker` container charges the saved card.
3. **Paid:** the winner gets an invoice. The seller gets a summary: price, our fee (10%) and payout.
4. **Declined:** the next-highest bidder gets an offer at their own highest bid, with 60 minutes to answer. If they refuse or the time runs out, the next one is asked. Never below the reserve price.
5. **Not sold:** the seller gets a tip for listing it again.

All emails are in Mailpit: http://localhost:8025. More in [automation/README.md](automation/README.md).

**Without Stripe keys (default)** the app uses pretend cards: one that works and one that is declined. Bella, Ben and the bots already have a pretend card. Chen has none.

**With Stripe test mode:**
1. Create a free Stripe account, stay in test mode, and copy the two keys from https://dashboard.stripe.com/test/apikeys.
2. Put them in `.env` as `STRIPE_SECRET_KEY` and `STRIPE_PUBLISHABLE_KEY`, then run `docker compose up -d`.
3. On the Payments page, save `4242 4242 4242 4242` (works) or `4000 0000 0000 0341` (declined when charged). Any future date and CVC.

Live keys are refused: the app does not start with them. Pretend cards saved earlier stay pretend until you replace them.

## API

Every call needs `Authorization: Bearer <token>` from `POST /api/auth/login`. Money is in whole cents.

| Call | Who | What |
|---|---|---|
| `GET /api/auctions?status=live` | all | List auctions. `mine=selling` or `mine=bidding` shows only yours |
| `POST /api/auctions` | seller | Create an auction, with `durationSeconds` from 10 seconds to 30 days |
| `PUT /api/auctions/:id` | seller | Change an auction before it starts |
| `GET /api/auctions/:id` | all | Price, leader, next lowest bid, end time and bids |
| `GET /api/auctions/:id/bids` | all | Bid history, newest first |
| `GET /api/auctions/:id/auctioneer` | all | The latest auctioneer lines |
| `POST /api/auctions/:id/bids` | bidder | Bid: `{ "bidId": "<uuid>", "amount": 15000 }`. Send the same `bidId` when retrying |
| `PUT /api/auctions/:id/max-bid` | bidder | Set or raise a max bid: `{ "amount": 50000 }` |
| `POST /api/photos` | seller | Upload one photo (JPEG, PNG or WebP, up to 5 MB) as the request body |
| `GET /api/photos/:name` | everyone | Show a photo |
| `POST /api/listing/draft` | seller | AI draft from `{ "photos": ["<name>"] }` |
| `POST /api/listing/price` | seller | Price suggestion from `title`, `category`, `condition`, and optional `brand` and `details` |
| `POST /api/auctions/:id/bids/:bidRowId/cancel` | admin | Cancel a bid in a live auction |
| `GET /api/payments` | bidder, seller | Your purchases and offers, or your sales |
| `POST /api/payments/:id/accept` and `/refuse` | bidder | Answer an offer |
| `GET /api/payments/card` | bidder | The saved card: brand and last 4 digits only |
| `PUT /api/payments/card/pretend` | bidder | Without Stripe: `{ "kind": "works" }` or `"declined"` |
| `POST /api/payments/card/setup` and `/confirm` | bidder | With Stripe: save a card (SetupIntent) |
| `GET /api/admin/alerts?status=open` | admin | Fraud alerts: `open`, `confirmed` or `dismissed` |
| `PUT /api/admin/alerts/:id` | admin | Decide: `{ "status": "confirmed" }` |
| `GET /api/admin/users/:id` | admin | Bidding history, alerts, and accounts with the same browser or network |
| `POST /api/admin/auctions/:id/bidders/:userId/cancel-bids` | admin | Cancel all bids of one person in a live auction |
| `POST /api/admin/users/:id/suspend` and `/reinstate` | admin | Suspend an account, or allow it again |

## Live events (Socket.IO)

Connect with `auth: { token }`, then send `auction:join` with an auction id, or `lobby:join` for lists.

| Event | When |
|---|---|
| `price:update` | Anything public changed. Holds the full live state and a `version` number |
| `bid:accepted` | New bids were saved, including automatic ones |
| `bid:cancelled` | An admin cancelled bids |
| `auction:extended` | A late bid moved the end time |
| `auctioneer:message` | The auctioneer said something. `source` is `ai` or `ready` |
| `auction:closed` | The auction ended, with the result |

## See it work

Every feature, step by step. The demo has three live and three upcoming auctions. In an auction you made yourself, choose a length of 1 minute to see the end quickly.

**Two people, two servers**
1. Open http://localhost and log in as Bidder. Open http://127.0.0.1 in another tab and log in as Bidder 2. (Two addresses, so each tab keeps its own login.)
2. Open the same auction in both. "Clock and connection (dev)" at the bottom shows which server each tab uses. If both show the same one, reload one tab.
3. Set a max bid in one tab and bid in the other. Both update at once.

**Schedule an auction**
1. Log in as Seller and press "New auction". Fill in the title, starting price and, if you like, a hidden reserve price.
2. Set a start time, or leave it empty to start now. Choose a length, for example 2 minutes, and publish.
3. Log in as Bidder. The auction is under upcoming or live auctions, and moves by itself when it starts.

**Two secret max bids**
1. In two tabs, as Bidder and Bidder 2, open the same auction.
2. Set a max bid of $500 above the price in the first tab, and $800 above it in the second.
3. The second bidder leads, at one step above the first bidder's max, not at their own max. The history marks the automatic bids.

**A late bid and the reserve price**
1. As Seller, publish an auction of 1 minute with a starting price of $100 and a reserve price of $300.
2. As Bidder, bid $100 when less than 30 seconds are left. The countdown goes back to 30 seconds.
3. Let it end. It is not sold, because the reserve was not met.

**A wrong device clock**
1. Add `?clockOffset=120000` to the address, or press "+2 min" in the dev panel.
2. The countdown still matches the other tab. The panel also shows what it would say without the correction.

**A listing from photos**
1. Log in as Seller and press "New auction".
2. Choose photos of one item and press "Write the listing with AI".
3. Check the text, compare the similar sold items, and press "Start at ..." to use the suggested price.
4. Publish. Bidders see the photos in the list and in the auction.

**The auctioneer**
1. Log in as Seller and publish an auction with a length of 1 minute.
2. Run a few slow bots: `docker compose run --rm tools npm run -s bots -- --bots 4 --max 300-900 --interval 4000-7000 --snipe 0`
3. Watch the "Auctioneer" box. With an AI key, some lines have an "AI" label.

**A fraud alert**
1. Log in as Seller, publish an auction, and log out.
2. In the same browser, log in as Bidder and bid on it. The browser is now linked to both accounts.
3. Log in as Admin. Within a few seconds there is an alert: same browser as the seller, and a new account.
4. Click the bidder's name to see the history. "Suspend account" removes the bid, and "Allow again" undoes the suspension.

**Cancel a bid**
1. Bid as Bidder, then higher as Bidder 2.
2. Log in as Admin, open the auction, and click Bidder 2's name (Ben) in the bid history.
3. Press "Cancel bids" next to the auction, then "Yes".
4. The price and the leader are worked out again, and every open screen changes at once.

**A card before the first bid**
1. Log in as Bidder 3, who has no card, and try to bid. The app asks for a card.
2. Open "Payments", choose the card that works, and bid again.

**A declined card and the next bidder**
1. Log in as Bidder 2. On "Payments", choose the card that is declined.
2. Log in as Seller and publish an auction with a length of 1 minute.
3. Bid as Bidder, then higher as Bidder 2, and wait for the end.
4. Log in as Bidder and open "Payments". There is an offer at your own highest bid. Accept it, and it is paid in a few seconds.
5. Open http://localhost:8025 to see every email, and "Sales" as Seller to see the fee and payout.

## Bots

With the app running and at least one auction live, 20 bots join the live auction that ends first:

```bash
docker compose run --rm tools npm run -s bots
```

They stop when the price passes their limits. The command keeps showing the price until the auction ends, so press Ctrl+C to leave earlier. Add options after `--`, for example:

```bash
docker compose run --rm tools npm run -s bots -- --bots 30 --max 500-3000 --interval 300-1500 --snipe 20
```

| Option | Default | Meaning |
|---|---|---|
| `--auction` | ends first | Auction id (the last part of the auction page address) |
| `--bots` | 20 | How many bots |
| `--max` | 500-5000 | The most each bot will pay, in dollars (random in this range) |
| `--interval` | 500-3000 | Thinking time between bids, in milliseconds |
| `--snipe` | 10 | % of bots that wait for the last 5 seconds |
| `--proxy` | 20 | % of bots that set one max bid instead |

## Load test

200 bidders with live connections bid on one auction, through nginx, on both servers. It takes about 80 seconds, checks its own results and exits with an error if any check fails.

```bash
docker compose run --rm tools npm run -s loadtest
```

Options: `--bidders 200 --duration 60 --overtime 15 --interval 500-2500 --proxy 10`. One bid in 20 is sent twice at the same moment, and everyone bids once more around the final second.

**Measured on one Mac laptop** (full report in [results/loadtest.json](results/loadtest.json)):

| Run | Bids sent | Per second | Accepted | Lost | Answer time p50 / p95 / p99 |
|---|---|---|---|---|---|
| Normal: 200 bidders | 9,592 | 130 | 3,711 | 0 | 12 / 30 / 198 ms |
| As fast as possible (`--duration 20 --overtime 5 --interval 20-100`) | 12,490 | 515 | 121 | 0 | 287 / 406 / 733 ms |
| `api2` killed for 5 seconds during the auction | 4,436 | 129 | 1,497 | 0 | 14 / 36 / 112 ms |

All 10 checks passed in each run: no lost, repeated, late or too-low bids, one correct winner, the correct final price, and the same result on all 200 screens.
Most other bids were "too low", because the price moved while they were on the way. That is a correct answer, not an error.
Everything shares one laptop, so these numbers show that bids are correct, not how fast a real deployment would be.

## Fraud test

Plays 30 auctions with 40 honest bidders and 10 hidden shills, using the real bidding code. The detector sees only the database. Who the shills are is written to a separate file and compared at the end. It takes a few seconds, and the alerts then appear on the admin screen.

```bash
docker compose run --rm tools npm run -s fraud-test -- --auctions 30 --shills 10
```

Other options: `--honest 40 --seed 101`. The same seed plays the same auctions. Each run replaces the data of the last run.

**Measured:** the points were chosen with seeds 1 to 8. Then 8 new seeds (101 to 108) were measured once:

| | Seed 101 ([results/fraud.json](results/fraud.json)) | All 8 new seeds |
|---|---|---|
| Caught | 7 of 10 | 50 of 80 |
| False alarms | 1 | 6 (of about 320 honest bidders) |
| Precision | 87.5% | 89% |
| Recall | 70% | 62.5% |
| Shills who bid in 3 or more of their seller's auctions | 7 of 8 | 50 of 64 (78%) |

Most missed shills bid only once or twice, or also bid normally elsewhere to hide. These shills are simulated by us, so real fraud will be harder to find.

## Known limits

- **Real Stripe is not tested yet.** The code for it is there and tested with a fake Stripe client. The demo uses pretend cards.
- **Fraud results come from cheats that we simulated.** Real ones will hide better.
- **One laptop.** The load test proves that bids are correct, not how fast a real deployment would be.
- **One Postgres and one Redis.** The API servers are doubled, the databases are not.
- **An email can arrive twice** if the worker stops exactly between sending it and saving that.
- **Late bids stop adding time 5 minutes after the planned end.** At the very last second of that, sniping is possible again.
- **Free AI limits.** When they are reached, the auctioneer uses ready-made lines and the seller fills in the listing by hand.
- **Demo security.** Demo passwords are public and there is no sign-up page. Set your own `JWT_SECRET` and `POSTGRES_PASSWORD` for anything beyond your own machine.

## Commands

If you have Node on your machine, `npm test`, `npm run bots`, `npm run loadtest` and `npm run fraud-test` are short forms of the Docker commands in this file.

See both servers answer in turn:

```bash
for i in 1 2 3 4; do curl -s localhost/health; echo; done
```

Run the backend tests (they use a separate `auction_test` database):

```bash
docker compose run --rm --build test
```

Run the web app's clock tests:

```bash
docker compose run --rm --build test-app
```

Start again with fresh demo data (this deletes the local database):

```bash
docker compose down -v && docker compose up --build
```
