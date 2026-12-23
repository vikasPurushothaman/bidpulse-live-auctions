import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { inTransaction } from '../db.js';
import { AppError } from '../errors.js';
import { extendedEnd, minNextBid, recompute, resolveBid, type Incoming, type NewBid } from './rules.js';

const tiers = config.BID_INCREMENTS;
const snipeRules = {
  windowMs: config.SNIPE_WINDOW_SECONDS * 1000,
  extendMs: config.SNIPE_EXTEND_SECONDS * 1000,
};

const dollars = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0 })}`;

/** What changed, as saved in the database. */
export type BidResult = {
  auctionId: string;
  duplicate: boolean; // a retry of something we already handled; nothing changed
  price: number | null;
  leaderId: string | null;
  endsAt: Date;
  extended: boolean;
  newBids: NewBid[];
};

/** From here until the transaction ends, no other server can change this auction. */
async function lockAuction(db: PoolClient, auctionId: string) {
  const { rows } = await db.query('SELECT * FROM auctions WHERE id = $1 FOR UPDATE', [auctionId]);
  if (!rows[0]) throw new AppError(404, 'auction_not_found', 'Auction not found');
  return rows[0];
}

const unchanged = (auction: any, duplicate: boolean): BidResult => ({
  auctionId: auction.id,
  duplicate,
  price: auction.current_price,
  leaderId: auction.leader_id,
  endsAt: auction.ends_at,
  extended: false,
  newBids: [],
});

/** Checks the rules, then saves the bids, price, leader and any extension. Needs the row lock. */
async function applyBid(db: PoolClient, auction: any, incoming: Incoming, bidId: string): Promise<BidResult> {
  // A separate query on purpose: the time must be read after we got the lock, not while waiting for it.
  const { rows } = await db.query(
    `SELECT clock_timestamp() AS now,
            (SELECT status FROM users WHERE id = $1) AS user_status,
            (SELECT amount FROM max_bids WHERE auction_id = $2 AND bidder_id = $3) AS leader_max`,
    [incoming.bidderId, auction.id, auction.leader_id],
  );
  const { now, user_status, leader_max } = rows[0];

  if (user_status !== 'active') throw new AppError(403, 'suspended', 'Your account is suspended');
  if (!['scheduled', 'live'].includes(auction.status) || now >= auction.ends_at) {
    throw new AppError(409, 'auction_closed', 'This auction has ended');
  }
  if (now < auction.start_at) throw new AppError(409, 'auction_not_started', 'This auction has not started yet');

  const state = {
    startingPrice: auction.starting_price,
    currentPrice: auction.current_price,
    leaderId: auction.leader_id,
  };
  const raisingOwnMax = incoming.kind === 'max' && state.leaderId === incoming.bidderId;
  const minimum = raisingOwnMax ? state.currentPrice! : minNextBid(state, tiers);
  if (incoming.amount < minimum) {
    throw new AppError(409, 'bid_too_low', `The lowest amount you can enter now is ${dollars(minimum)}`);
  }

  const result = resolveBid(state, leader_max, incoming, tiers);

  for (const bid of result.bids) {
    // The client's own bid keeps the client's id. Automatic bids get a new one.
    const id = bid.isProxy ? randomUUID() : bidId;
    await db.query(
      `INSERT INTO bids (bid_id, auction_id, bidder_id, amount, is_proxy, created_at)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp())`,
      [id, auction.id, bid.bidderId, bid.amount, bid.isProxy],
    );
  }

  // Raising your own secret max changes nothing in public, so it must not extend the auction.
  const newEnd = result.bids.length
    ? extendedEnd(
        { endsAt: auction.ends_at.getTime(), maxEndAt: auction.max_end_at.getTime() },
        now.getTime(),
        snipeRules,
      )
    : null;
  const endsAt = newEnd === null ? auction.ends_at : new Date(newEnd);

  await db.query(
    `UPDATE auctions
     SET status = 'live', current_price = $2, leader_id = $3, ends_at = $4, extension_count = extension_count + $5
     WHERE id = $1`,
    [auction.id, result.price, result.leaderId, endsAt, newEnd === null ? 0 : 1],
  );
  return {
    auctionId: auction.id,
    duplicate: false,
    price: result.price,
    leaderId: result.leaderId,
    endsAt,
    extended: newEnd !== null,
    newBids: result.bids,
  };
}

export async function placeBid(input: {
  auctionId: string;
  bidderId: string;
  bidId: string;
  amount: number;
}): Promise<BidResult> {
  const { auctionId, bidderId, bidId, amount } = input;
  const reused = () => new AppError(409, 'bid_id_reused', 'This bid id was already used for a different bid');
  try {
    return await inTransaction(async (db) => {
      const auction = await lockAuction(db, auctionId);

      // A retry gets the same answer, even if the auction has closed since.
      const { rows } = await db.query('SELECT auction_id, bidder_id, amount FROM bids WHERE bid_id = $1', [bidId]);
      const saved = rows[0];
      if (saved) {
        const same = saved.auction_id === auctionId && saved.bidder_id === bidderId && saved.amount === amount;
        if (!same) throw reused();
        return unchanged(auction, true);
      }
      return applyBid(db, auction, { bidderId, amount, kind: 'manual' }, bidId);
    });
  } catch (err: any) {
    // Same id sent to two auctions at the same moment: the UNIQUE rule in the database catches it.
    if (err?.code === '23505' && err.constraint === 'bids_bid_id_key') throw reused();
    throw err;
  }
}

export async function setMaxBid(input: { auctionId: string; bidderId: string; amount: number }): Promise<BidResult> {
  const { auctionId, bidderId, amount } = input;
  return inTransaction(async (db) => {
    const auction = await lockAuction(db, auctionId);
    const { rows } = await db.query('SELECT amount FROM max_bids WHERE auction_id = $1 AND bidder_id = $2', [
      auctionId,
      bidderId,
    ]);
    const existing = rows[0]?.amount;
    if (existing === amount) return unchanged(auction, true);
    if (existing > amount) {
      throw new AppError(409, 'max_bid_too_low', `Your max bid is already ${dollars(existing)}. You can only raise it`);
    }

    const result = await applyBid(db, auction, { bidderId, amount, kind: 'max' }, randomUUID());
    await db.query(
      `INSERT INTO max_bids (auction_id, bidder_id, amount, created_at, updated_at)
       VALUES ($1, $2, $3, clock_timestamp(), clock_timestamp())
       ON CONFLICT (auction_id, bidder_id) DO UPDATE SET amount = $3, updated_at = clock_timestamp()`,
      [auctionId, bidderId, amount],
    );
    return result;
  });
}

/** Admin: removes one bid, then works out the price and leader again. */
export async function cancelBid(bidRowId: number): Promise<BidResult> {
  return inTransaction(async (db) => {
    const found = await db.query('SELECT auction_id, bidder_id FROM bids WHERE id = $1', [bidRowId]);
    if (!found.rows[0]) throw new AppError(404, 'bid_not_found', 'Bid not found');
    const { auction_id: auctionId, bidder_id: bidderId } = found.rows[0];

    const auction = await lockAuction(db, auctionId);
    const time = await db.query('SELECT clock_timestamp() AS now');
    if (auction.status !== 'live' || time.rows[0].now >= auction.ends_at) {
      throw new AppError(409, 'auction_closed', 'Bids can only be cancelled while the auction is live');
    }
    const cancelled = await db.query(`UPDATE bids SET status = 'cancelled' WHERE id = $1 AND status = 'valid'`, [bidRowId]);
    if (!cancelled.rowCount) return unchanged(auction, true);

    // Their max bid goes too, or the system would simply bid for them again.
    await db.query('DELETE FROM max_bids WHERE auction_id = $1 AND bidder_id = $2', [auctionId, bidderId]);

    const choices = await db.query(
      `SELECT bidder_id AS "bidderId", amount, kind FROM (
         SELECT bidder_id, amount, 'manual' AS kind, created_at AS at FROM bids
         WHERE auction_id = $1 AND status = 'valid' AND NOT is_proxy
         UNION ALL
         SELECT bidder_id, amount, 'max', updated_at FROM max_bids WHERE auction_id = $1
       ) c ORDER BY at`,
      [auctionId],
    );
    const { price, leaderId } = recompute(auction.starting_price, choices.rows as Incoming[], tiers);

    // Automatic bids that only happened because of the cancelled one are no longer true.
    await db.query(
      `UPDATE bids SET status = 'cancelled'
       WHERE auction_id = $1 AND status = 'valid' AND is_proxy AND (bidder_id = $2 OR $3::bigint IS NULL OR amount > $3)`,
      [auctionId, bidderId, price],
    );

    const newBids: NewBid[] = [];
    if (leaderId !== null && price !== null) {
      const atPrice = await db.query(
        `SELECT 1 FROM bids WHERE auction_id = $1 AND bidder_id = $2 AND amount = $3 AND status = 'valid'`,
        [auctionId, leaderId, price],
      );
      if (!atPrice.rowCount) {
        newBids.push({ bidderId: leaderId, amount: price, isProxy: true });
        await db.query(
          `INSERT INTO bids (bid_id, auction_id, bidder_id, amount, is_proxy, created_at)
           VALUES ($1, $2, $3, $4, true, clock_timestamp())`,
          [randomUUID(), auctionId, leaderId, price],
        );
      }
    }
    await db.query('UPDATE auctions SET current_price = $2, leader_id = $3 WHERE id = $1', [auctionId, price, leaderId]);
    return { ...unchanged(auction, false), price, leaderId, newBids };
  });
}
