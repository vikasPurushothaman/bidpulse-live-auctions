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

## Correct bids: a row lock per auction
- **Options:** a Postgres row lock, a Redis Lua script, or one server that owns each auction.
- **Choice:** `SELECT ... FOR UPDATE`. Bids on one auction run one at a time on any server, and the bid, price and end time are saved together.
- **Trade-off:** one very busy auction is limited by how fast Postgres handles one bid after another. Different auctions do not slow each other down.

## Time comes from the database, after the lock
- **Options:** the client's clock, each server's clock, or the database clock.
- **Choice:** the database clock, because both servers share it. It is read after getting the lock, so a bid that waited past the end is rejected.

## Max bids
- **Choice:** price = min(top max, second max + one step), and the earlier of two equal max bids leads. Automatic bids are saved in the history, so everyone can see why the price moved.
- **Trade-off:** the price does not jump to the reserve on its own. A leader can raise their own bid to reach it.

## Limits on late-bid extensions
- **Options:** no limit, a maximum number, or a latest end time.
- **Choice:** a latest end time, 5 minutes after the planned end. We first also had a maximum of 10 extensions, but a test run showed that quick bids use them up while adding almost no time. After that, a last-second bid would have worked.
- **Trade-off:** at the very last allowed second, sniping is possible again.

## Closing exactly once
- **Options:** a Redis lock, or `FOR UPDATE SKIP LOCKED`.
- **Choice:** `SKIP LOCKED`. The winner is already decided in Postgres, so a second lock system is not needed. Both servers run the closer, so closing continues if one stops.
- **Trade-off:** an auction can show as live for about a second after its end. Bids in that second are still rejected.

## Cancelling a bid
- **Options:** go back to the last valid bid, or work everything out again.
- **Choice:** work it out again from manual bids and max bids. Otherwise the price would stay at a level that a fake bid pushed it to.
- **Trade-off:** only possible while the auction is live. Extensions are not undone.
