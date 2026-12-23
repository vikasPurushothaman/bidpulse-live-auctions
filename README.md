# BidPulse: AI-powered live auction house

Sellers list items, bidders compete live, and AI helps with listings, commentary and fraud checks.
**Status:** Phase 1 (bid engine, API only). Live screens and AI arrive in later phases.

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
                     -> api1 / api2 (take turns) -> Postgres, Redis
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
| `GET /api/auctions?status=live` | all | List auctions |
| `POST /api/auctions` | seller | Create an auction, with `durationSeconds` from 10 seconds to 30 days |
| `GET /api/auctions/:id` | all | Price, leader, next lowest bid, end time |
| `GET /api/auctions/:id/bids` | all | Bid history, newest first |
| `POST /api/auctions/:id/bids` | bidder | Bid: `{ "bidId": "<uuid>", "amount": 15000 }`. Send the same `bidId` when retrying |
| `PUT /api/auctions/:id/max-bid` | bidder | Set or raise a max bid: `{ "amount": 50000 }` |
| `POST /api/auctions/:id/bids/:bidRowId/cancel` | admin | Cancel a bid in a live auction |

## Commands

See both servers answer in turn:

```bash
for i in 1 2 3 4; do curl -s localhost/health; echo; done
```

Run the backend tests (they use a separate `auction_test` database):

```bash
docker compose run --rm --build test
```

Start again with fresh demo data (this deletes the local database):

```bash
docker compose down -v && docker compose up --build
```
