# BidPulse: AI-powered live auction house

Sellers list items, bidders compete live, and AI helps with listings, commentary and fraud checks.
**Status:** Phase 3 (live bidding, bots and a load test). AI features arrive in later phases.

## Start

You need Docker with Compose. No keys or `.env` file are required.

```bash
docker compose up --build
```

- Web app: http://localhost
- Email inbox (Mailpit): http://localhost:8025

If port 80 is busy, copy `.env.example` to `.env` and change `HTTP_PORT`.

## Demo accounts

The login page has one-click buttons. The password for every account is `demo1234`.

| Role | Email |
|---|---|
| Seller | seller@demo.com, seller2@demo.com |
| Bidder | bidder@demo.com, bidder2@demo.com, bidder3@demo.com |
| Admin | admin@demo.com |

## How it fits together

```
browser -> nginx :80 -> app (React files)
                     -> api1 / api2 (take turns) -> Postgres (bids, prices, winners)
                                                 -> Redis (passes live updates between api1 and api2)
migrate: creates tables and demo data once, before the APIs start
```

## Bidding rules

- **Steps:** below $1,000 the next bid is at least $50 higher; from $1,000 it is $100, from $5,000 $250, from $20,000 $500.
- **Max bid:** the system bids for you, up to your secret limit. Price = the lower of the top max and the second max plus one step. Equal max bids: the earlier one leads.
- **Late bids:** a bid with less than 30 seconds left moves the end to 30 seconds from now, up to 5 minutes past the planned end.
- **Reserve:** the item is not sold below it. Bidders only see whether it is met.
- **Cancelled bid (admin):** price and leader are worked out again from the remaining bids. That bidder's max bid is removed too.

Change the steps and late-bid settings in `.env` (see `.env.example`).

## API

Every call needs `Authorization: Bearer <token>` from `POST /api/auth/login`. Money is in whole cents.

| Call | Who | What |
|---|---|---|
| `GET /api/auctions?status=live` | all | List auctions. `mine=selling` or `mine=bidding` shows only yours |
| `POST /api/auctions` | seller | Create an auction, with `durationSeconds` from 10 seconds to 30 days |
| `PUT /api/auctions/:id` | seller | Change an auction before it starts |
| `GET /api/auctions/:id` | all | Price, leader, next lowest bid, end time and bids |
| `GET /api/auctions/:id/bids` | all | Bid history, newest first |
| `POST /api/auctions/:id/bids` | bidder | Bid: `{ "bidId": "<uuid>", "amount": 15000 }`. Send the same `bidId` when retrying |
| `PUT /api/auctions/:id/max-bid` | bidder | Set or raise a max bid: `{ "amount": 50000 }` |
| `POST /api/auctions/:id/bids/:bidRowId/cancel` | admin | Cancel a bid in a live auction |

## Live events (Socket.IO)

Connect with `auth: { token }`, then send `auction:join` with an auction id, or `lobby:join` for lists.

| Event | When |
|---|---|
| `price:update` | Anything public changed. Holds the full live state and a `version` number |
| `bid:accepted` | New bids were saved, including automatic ones |
| `bid:cancelled` | An admin cancelled bids |
| `auction:extended` | A late bid moved the end time |
| `auction:closed` | The auction ended, with the result |

## See it work

**Two people, two servers**
1. Open http://localhost and log in as Bidder. Open http://127.0.0.1 in another tab and log in as Bidder 2. (Two addresses, so each tab keeps its own login.)
2. Open the same auction in both. "Clock and connection (dev)" at the bottom shows which server each tab uses. If both show the same one, reload one tab.
3. Set a max bid in one tab and bid in the other. Both update at once.

**A wrong device clock**
1. Add `?clockOffset=120000` to the address, or press "+2 min" in the dev panel.
2. The countdown still matches the other tab. The panel also shows what it would say without the correction.

**A short auction:** log in as Seller, press "New auction", leave the start time empty and set the length to 1 minute.

## Bots

With the app running and at least one auction live, 20 bots join the live auction that ends first:

```bash
docker compose run --rm tools npm run -s bots
```

Add options after `--`, for example:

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

## Commands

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
