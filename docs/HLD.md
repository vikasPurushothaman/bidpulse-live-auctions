# High-level design (HLD)

The main parts of BidPulse, what each one does, and how they work together. The details inside each part are in [LLD.md](LLD.md). The reasons for each choice are in [DECISIONS.md](../DECISIONS.md). This page describes the system as it is built.

## 1. Goals

| Must do | What it means for the design |
|---|---|
| Never lose a bid, and always pick one correct winner | One database decides, with one bid at a time per auction |
| Run on two servers at once | No important state in one server's memory |
| Show everyone the same price and countdown | Live messages, and one shared clock |
| Use AI without trusting it | AI writes words. Code decides prices, order and winners |
| Run with one command and no keys | Everything in Docker, with a fallback for AI and payments |

## 2. The parts

```mermaid
flowchart TB
  subgraph Browser
    S[Seller screens]
    B[Bidder screens]
    AD[Admin screens]
  end
  Browser -->|HTTP and websocket| N[nginx load balancer]
  N --> A1[API server 1]
  N --> A2[API server 2]
  N --> W[Web app files]
  A1 --> P[(PostgreSQL)]
  A2 --> P
  A1 <--> R[(Redis)]
  A2 <--> R
  A1 -.-> AI[AI provider]
  A2 -.-> AI
  K[Worker] --> P
  K <--> R
  K -.-> ST[Stripe test mode]
  K --> M[Mailpit inbox]
```

| Part | Job | If it stops |
|---|---|---|
| nginx | Sends requests to the two API servers in turn | The site cannot be reached |
| API server (two copies) | Login, auctions, bids, live messages, AI, fraud checks, opening and closing auctions | The other copy continues |
| PostgreSQL | The single source of truth: bids, prices, end times, winners, payments | Bidding stops. Nothing is guessed |
| Redis | Passes live messages between the servers, short locks for the auctioneer, the worker's job queue | Bids stay correct. Live messages between servers, commentary and the worker pause |
| Worker | Charges winners, handles offers, sends emails | The work waits in PostgreSQL and continues later |
| AI provider | Writes listing drafts and commentary | Ready-made lines, and the seller fills in the form |
| Stripe (optional) | Charges cards | The payment stays waiting and is tried again |

## 3. The main flows

**A bid**
1. The browser sends the bid over HTTP. nginx picks a server.
2. The server locks that auction in PostgreSQL, checks the rules, and saves the bid, price and end time together.
3. Only after saving, it sends the new price to everyone in the auction. Redis carries the message to the other server.

**The end of an auction**
1. Both servers look every second for auctions whose time is up. A database lock makes sure that only one of them closes each auction.
2. The result, the payment and the first email are saved in one step.
3. The worker charges the winner. If the card is declined, the next bidder gets an offer.

**A listing from photos**
1. The seller uploads photos. The AI returns a draft without a price.
2. Code checks the draft and suggests a price from similar sold items.
3. The seller edits and publishes.

**A fraud check**
1. After bids are saved, a background check gives points for suspicious clues.
2. From 50 points, the admin gets an alert with the reasons. The admin decides.

## 4. The most important choices

| Question | Choice | Instead of |
|---|---|---|
| How do bids stay correct? | A row lock in PostgreSQL | Redis Lua, or one owner server per auction |
| How do screens stay live? | Socket.IO with a Redis adapter | Asking the server every second |
| Whose clock counts? | The database clock | The device or server clock |
| How are payments started? | Saved with the sale, done by a worker | Charging while the auction closes |
| How is fraud found? | Points with reasons, and a person decides | Machine learning |

## 5. Where it reaches its limit

- **One very busy auction** is limited by its row lock. Adding API servers does not help there, but it does help with many auctions and many viewers.
- **PostgreSQL and Redis** each run once here. In production they need a standby copy.

What would change for a real launch is in [DECISIONS.md](../DECISIONS.md#what-i-would-change-at-real-scale).
