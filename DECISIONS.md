# Decisions

## PostgreSQL for bids
- **Options:** PostgreSQL, MongoDB, Redis only.
- **Choice:** PostgreSQL. Bids need transactions and row locks, and constraints catch mistakes in our code.
- **Trade-off:** bids on one auction wait for each other. Different auctions do not.

## Two API containers behind nginx
- **Options:** one Node process, Node cluster mode, two containers.
- **Choice:** two containers taking turns. It proves that no important state lives in one server's memory.
- **Trade-off:** shared state must go through Postgres or Redis.

## A one-off migrate container
- **Options:** migrate when each API starts, or in a separate step.
- **Choice:** a separate step that must finish before the APIs start, so two servers never race to change tables.
- **Trade-off:** one more service in the compose file.

## JWT login
- **Options:** JWT, or sessions stored in Redis.
- **Choice:** JWT, because either server can check it alone.
- **Trade-off:** a token works until it expires (12 hours). Actions that depend on account status must check the database. The web app keeps the token in localStorage, which is simple but readable by any injected script; httpOnly cookies would be safer in production.

## Money as whole cents
- **Options:** decimals, or integers in cents.
- **Choice:** integers, because floating point drifts (0.1 + 0.2 is not exactly 0.3).

## Bid order from an increasing id
- **Options:** sort by timestamp, or by a database-generated id.
- **Choice:** the id. Two bids can share a timestamp, but never an id.

## Failover in nginx
- **Options:** live DNS lookup of the API containers, or a fixed list read when nginx starts.
- **Choice:** a fixed list with a 1-second connect timeout. In our tests, live lookup rebuilt the list in the middle of a retry, so some logins failed when a server stopped.
- **Trade-off:** nginx must restart if an API container gets a new address. Compose is set to do that.
