# How I approached this

I split the brief into nine small phases and built them one at a time, with the riskiest part, the bidding, early. I built it together with an AI coding assistant.

For every phase:

1. The AI explained the plan: what, why, and the alternatives.
2. I read it, asked questions, and approved it before any code was written.
3. The AI wrote the code and the tests on a separate branch.
4. The tests were run, and the feature was tried in the running app.
5. I approved the pull request, and only then did the next phase start.

## Phase 0: Foundation
Get the whole system running before adding features.
- One command starts everything: Postgres, Redis, two API servers behind nginx, the web app and a test inbox
- Database tables, demo data, and login for sellers, bidders and admins

[Pull request 1](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/1)

## Phase 1: Bid engine
The most important part, so it came first and has the most careful tests.
- Price steps, secret max bids, reserve price, and extra time for late bids
- A row lock per auction, so two bids can never both win
- Closing an auction exactly once, and cancelling a bid with the price worked out again

[Pull request 2](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/2)

## Phase 2: Live updates and screens
Make every screen show the same thing at the same time.
- Live prices and bid history across both servers
- A countdown that is right even when the device clock is wrong
- Seller and bidder screens

[Pull request 3](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/3)

## Phase 3: Bots and load test
Prove that bidding is correct before building on top of it.
- Bidder bots, including last-second bids
- A load test with 200 bidders that compares every answer with the database

[Pull request 4](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/4)

## Phase 4: AI listing assistant
AI writes the words, code suggests the price.
- A listing draft from photos
- A starting price based on similar sold items
- A check of every AI answer, and an example draft when there is no key

[Pull request 5](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/5)

## Phase 5: AI auctioneer
Live commentary that cannot announce a wrong price.
- Announcements for new bids, extra time, going once, going twice and sold
- A check of every name and number, with ready-made lines as the fallback

[Pull request 6](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/6)

## Phase 6: Fraud detection and admin
The computer warns, a person decides.
- Points for suspicious clues, and alerts that show the reasons
- Admin screens to review alerts, cancel bids and suspend accounts
- A test with hidden fake bidders that counts how many were caught and how many alarms were false

[Pull request 7](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/7)

## Phase 7: Payments and automation
Finish the sale after the auction ends.
- A saved card before bidding, and a charge for the winner
- An offer to the next bidder when the card is declined
- A worker that sends the winner email, invoice, seller payout and relisting tip

[Pull request 8](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/8)

## Phase 8: Docs and final checks
Make sure someone else can run it.
- README, decisions and measured results
- A test on a fresh copy, following the README step by step, and fixes for what was unclear or missing

[Pull request 9](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/9)

The reasons behind each choice are in [DECISIONS.md](DECISIONS.md).
