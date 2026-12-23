# How I approached this

I started with the system design, not with code. First the high-level design (HLD), then the low-level design (LLD). After that, I decided the phases and their order.

## Step 1: High-level design (HLD)
The main parts, and what each one is responsible for:
- **Web app** (React): screens for sellers, bidders and admins
- **nginx**: shares the work between two identical API servers
- **Two API servers** (Node.js, Express, Socket.IO): bidding, live updates, AI and fraud checks
- **PostgreSQL**: the only place that decides bids, prices and winners
- **Redis**: passes live updates between the two servers
- **AI**: writes words only, never decides a price or a winner
- **After the auction**: payment and emails

One command starts all of it.

## Step 2: Low-level design (LLD)
The details that had to be right before building:
- **Tables:** users, items, auctions, bids, max bids, sold items, fraud alerts, payments and notifications
- **Placing a bid:** lock the auction row, check the rules, save the bid, all in one transaction
- **Repeated requests:** every bid has its own id, so a retry counts only once
- **Max bids:** price = the lower of the top max and the second max plus one step
- **Late bids:** extra time in the last 30 seconds, with a limit
- **Live events:** price, accepted bid, extra time, auctioneer line and auction closed
- **Countdown:** each browser works out how wrong its clock is and follows the server's time

## Step 3: The phases
I split the work into nine small phases, with the riskiest part, the bidding, right after the foundation. I built them one at a time, together with an AI coding assistant. For every phase:

1. I approved the approach before any code was written.
2. The code and tests were written on a separate branch.
3. The tests were run, and the feature was tried in the running app.
4. I approved the pull request before it was merged.

### Phase 0: Foundation
Get the whole system running before adding features.
- One command starts everything: Postgres, Redis, two API servers behind nginx, the web app and a test inbox
- Database tables, demo data, and login for sellers, bidders and admins

[Pull request 1](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/1)

### Phase 1: Bid engine
The most important part, so it came right after the foundation.
- Price steps, secret max bids, reserve price, and extra time for late bids
- A row lock per auction, so two bids can never both win
- Closing an auction exactly once, and cancelling a bid with the price worked out again

[Pull request 2](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/2)

### Phase 2: Live updates and screens
Make every screen show the same thing at the same time.
- Live prices and bid history across both servers
- A countdown that is right even when the device clock is wrong
- Seller and bidder screens

[Pull request 3](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/3)

### Phase 3: Bots and load test
Prove that bidding is correct before building on top of it.
- Bidder bots, including last-second bids
- A load test with 200 bidders that compares every answer with the database

[Pull request 4](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/4)

### Phase 4: AI listing assistant
AI writes the words, code suggests the price.
- A listing draft from photos
- A starting price based on similar sold items
- A check of every AI answer, and an example draft when there is no key

[Pull request 5](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/5)

### Phase 5: AI auctioneer
Live commentary that cannot announce a wrong price.
- Announcements for new bids, extra time, going once, going twice and sold
- A check of every name and number, with ready-made lines as the fallback

[Pull request 6](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/6)

### Phase 6: Fraud detection and admin
The computer warns, a person decides.
- Points for suspicious clues, and alerts that show the reasons
- Admin screens to review alerts, cancel bids and suspend accounts
- A test with hidden fake bidders that counts how many were caught and how many alarms were false

[Pull request 7](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/7)

### Phase 7: Payments and automation
Finish the sale after the auction ends.
- A saved card before bidding, and a charge for the winner
- An offer to the next bidder when the card is declined
- A worker that sends the winner email, invoice, seller payout and relisting tip

[Pull request 8](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/8)

### Phase 8: Docs and final checks
Make sure someone else can run it.
- README, decisions and measured results
- A test on a fresh copy, following the README step by step, and fixes for what was unclear or missing

[Pull request 9](https://github.com/vikasPurushothaman/bidpulse-live-auctions/pull/9)

The reasons behind each choice are in [DECISIONS.md](DECISIONS.md).
