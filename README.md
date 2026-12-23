# BidPulse: AI-powered live auction house

Sellers list items, bidders compete live, and AI helps with listings, commentary and fraud checks.
**Status:** Phase 0 (foundation). Bidding, live updates and AI arrive in later phases.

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
