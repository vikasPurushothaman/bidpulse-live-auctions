# Automation after an auction

The background worker does this work. It is a small program in its own container (`worker` in `docker-compose.yml`), with a job queue in Redis (BullMQ). Every email lands in Mailpit: http://localhost:8025.

| When | What the worker does |
|---|---|
| Auction sold | Emails the winner and charges the saved card |
| Paid | Sends the winner an invoice, and the seller a summary: price, fee, payout |
| Card declined | Emails the buyer, and offers the item to the next-highest bidder at their own highest bid |
| Offer refused, or time is up | Offers it to the next bidder, and so on. If nobody is left, tells the seller |
| Not sold | Sends the seller a tip: a lower start from similar sold items, or a lower reserve |

The code is in `backend/src/automation/` (emails and jobs), `backend/src/payments/` (charging and offers) and `backend/src/worker.ts`, because it shares the database code and the tests with the backend.

**Nothing gets lost:** the work is first saved in PostgreSQL, in the same transaction that closes the auction. Every 2 seconds the worker puts waiting work into the queue. A failed job is tried up to 10 times with longer and longer breaks, and after that it is queued again.
