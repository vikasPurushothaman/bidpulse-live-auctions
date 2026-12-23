# Low-level design (LLD)

The details inside each part: tables, steps, rules and messages. The big picture is in [HLD.md](HLD.md). This page describes the system as it is built.

## 1. Tables

```mermaid
erDiagram
  users ||--o{ items : sells
  users ||--o| cards : saves
  users ||--o{ user_devices : "logs in from"
  items ||--o{ auctions : "is sold in"
  auctions ||--o{ bids : has
  auctions ||--o{ max_bids : has
  auctions ||--o{ payments : "is paid by"
  auctions ||--o{ fraud_alerts : raises
  auctions ||--o{ notifications : causes
  users ||--o{ bids : places
  users ||--o{ max_bids : sets
  auctions {
    uuid id
    text status
    timestamptz ends_at
    timestamptz max_end_at
    bigint current_price
    uuid leader_id
    uuid winner_id
    bigint version
  }
  bids {
    bigint id
    uuid bid_id
    bigint amount
    boolean is_proxy
    text status
  }
  payments {
    bigint id
    bigint amount
    text status
    timestamptz offer_expires_at
  }
```

`sold_items` stands alone and is used for price suggestions. All tables are in `backend/migrations/`.

**Rules that the database itself protects**

| Rule | How |
|---|---|
| A retried bid counts once | `bids.bid_id` is unique |
| Two bids never have the same place in line | `bids.id` always goes up |
| Only a sold auction has a winner, and it always has one | A check on `auctions` |
| Extra time never passes the limit | `max_end_at >= ends_at` |
| One max bid per person per auction | Unique auction and bidder |
| An item never has two buyers | Only one offered, pending or succeeded payment per auction |

Money is stored in whole cents, so $420.50 is `42050`.

## 2. Placing a bid

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as API server
  participant P as PostgreSQL
  participant E as Everyone in the room
  B->>A: POST bid (bidId, amount)
  A->>P: Begin, lock the auction row
  A->>P: Seen this bidId before?
  A->>P: Read the time, the account and the card
  Note over A: Check the rules, work out price and leader
  A->>P: Save bids, price, leader, end time, version + 1
  A->>P: Commit
  A-->>E: price:update
  A->>B: 201 accepted, or the reason why not
```

1. **Lock first.** `SELECT ... FOR UPDATE` on the auction row. A second bid waits here, on either server.
2. **Retry?** The same `bidId` with the same data gets a success answer and is not saved again. Different data is refused.
3. **Read the time after getting the lock.** A bid that waited past the end is late.
4. **Check** in this order: account active, card saved, auction still open, auction started, amount high enough.
5. **Work out** price and leader with pure functions in `bidding/rules.ts`, which use no database and no clock.
6. **Save everything together.** If the server stops halfway, nothing is saved.
7. **Announce** only after the commit.

## 3. Bid rules

**Steps:** from $0 it is $50, from $1,000 $100, from $5,000 $250, from $20,000 $500.

**Max bids:** price = the lower of the top max, and the second max plus one step. If two are equal, the earlier one leads.

| Example | Result |
|---|---|
| Bella has a max of $600, then Ben sets $900 | Ben leads at $650 |
| Bella has a max of $600, then Ben bids $400 by hand | Bella leads at $450 |
| Bella has a max of $600, then Ben sets $600 | Bella leads at $600, because she was first |

**Late bids:** with less than 30 seconds left, the end moves to 30 seconds from now, but never past `max_end_at` (5 minutes after the planned end).

**Cancelled bid:** the price is worked out again from what people chose themselves: bids by hand and max bids. Automatic bids are only a result, so they are not used.

## 4. The life of an auction

```mermaid
stateDiagram-v2
  [*] --> scheduled
  scheduled --> live: start time reached
  live --> live: bid, extra time, cancelled bid
  live --> sold: time up, a leader, and reserve met
  live --> unsold: time up, no bids or reserve not met
  sold --> [*]
  unsold --> [*]
```

Both servers check every second. `FOR UPDATE SKIP LOCKED` means: take an ended auction that nobody else is working on. So each auction is closed exactly once.

## 5. Live messages

| Message | Sent when |
|---|---|
| `price:update` | Anything public changed. Contains the full public state |
| `bid:accepted`, `bid:cancelled` | Bids were saved or cancelled |
| `auction:extended` | A late bid added time |
| `auctioneer:message` | The auctioneer said something |
| `auction:closed` | The auction ended |

Each public change raises the auction's `version`. A screen ignores an older version, and loads the state again when it misses one.

## 6. The countdown

1. The browser notes its time `t0`, asks the server for the time, and notes `t1` when the answer arrives.
2. Difference = server time - (t0 + t1) / 2.
3. It keeps the last 8 answers and trusts the fastest one, because it had the least room for error.

**Example:** the device is 2 minutes fast. It asks at 10:02:00.0 and hears back at 10:02:00.2 that the time is 10:00:00.1. The middle is 10:02:00.1, so the difference is -120 seconds.

The countdown is only for display. The database decides whether a bid is on time.

## 7. After the auction

```mermaid
stateDiagram-v2
  [*] --> pending: winner
  pending --> succeeded: card charged
  pending --> failed: card declined
  failed --> offered: next bidder
  offered --> pending: accepted
  offered --> refused
  offered --> expired: 60 minutes over
  refused --> offered: next bidder
  expired --> offered: next bidder
  succeeded --> [*]
```

Each person asked has their own row in `payments`, so "next bidder" is a new row. If nobody is left, the seller gets an email.

1. The payment row is saved in the same transaction that closes the auction.
2. Every 2 seconds the worker reads the waiting work from PostgreSQL and puts it in a Redis queue. A failed job is tried up to 10 times, with longer and longer waits.
3. Each charge has a fixed key, so a retry cannot charge twice.
4. No lock is held while waiting for Stripe.

## 8. AI checks

| Part | What the AI gets | What code checks | If it fails |
|---|---|---|---|
| Listing | Photos | The answer fits a fixed shape (Zod), with no price | Up to 3 tries, then the seller fills in the form |
| Auctioneer | Item, price and leader, after saving | Every number, name and claim in the line | A ready-made line |

A short lock in Redis decides which server speaks, so no line appears twice.

## 9. Fraud points

Each clue is a small function in `fraud/signals.ts`. The points are added up, and 50 or more make an alert. Example: same browser as the seller (45) and a new account (10) make 55, so there is an alert. The full list is in the [README](../README.md#fraud-detection).

## 10. Where to find it

| Topic | Code in `backend/src/` |
|---|---|
| Bid rules, saving, closing | `bidding/rules.ts`, `bidding/service.ts`, `bidding/closer.ts` |
| Live messages and clock | `realtime.ts`, `clock.ts`, and `app/src/clock.ts` in the web app |
| Listing and prices | `listing/`, `ai/` |
| Auctioneer | `auctioneer/` |
| Fraud | `fraud/` |
| Payments and emails | `payments/`, `automation/`, `worker.ts` |
