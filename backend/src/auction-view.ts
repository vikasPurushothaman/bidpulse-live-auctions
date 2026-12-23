import type { Pool, PoolClient } from 'pg';
import { minNextBid, reserveMet } from './bidding/rules.js';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';

type Db = Pool | PoolClient;
export type Viewer = { id: string; role: string };

export const SELECT_AUCTION = `
  SELECT a.*, i.title, i.description, i.category, i.condition, i.photos, i.seller_id,
         s.name AS seller_name, l.name AS leader_name,
         (SELECT count(*) FROM bids b WHERE b.auction_id = a.id AND b.status = 'valid') AS bid_count
  FROM auctions a
  JOIN items i ON i.id = a.item_id
  JOIN users s ON s.id = i.seller_id
  LEFT JOIN users l ON l.id = a.leader_id`;

const SELECT_BIDS = `
  SELECT b.id, b.bidder_id AS "bidderId", u.name AS "bidderName", b.amount,
         b.is_proxy AS "isProxy", b.status, b.created_at AS "createdAt"
  FROM bids b JOIN users u ON u.id = b.bidder_id`;

export type PublicBid = {
  id: number;
  bidderId: string;
  bidderName: string;
  amount: number;
  isProxy: boolean;
  status: 'valid' | 'cancelled';
  createdAt: Date;
};

/** The part that changes during an auction. Safe to send to everyone: no max bids and no reserve amount. */
export function toLive(row: any) {
  const open = row.status === 'scheduled' || row.status === 'live';
  const state = { startingPrice: row.starting_price, currentPrice: row.current_price, leaderId: row.leader_id };
  return {
    id: row.id as string,
    version: row.version as number,
    status: row.status as string,
    startAt: row.start_at as Date,
    endsAt: row.ends_at as Date,
    extensionCount: row.extension_count as number,
    // True once the end cannot move any more: late bids still count but add no time.
    finalTime: row.ends_at >= row.max_end_at,
    currentPrice: row.current_price as number | null,
    minNextBid: open ? minNextBid(state, config.BID_INCREMENTS) : null,
    leaderId: row.leader_id as string | null,
    leaderName: row.leader_name as string | null,
    winnerId: row.winner_id as string | null,
    bidCount: row.bid_count as number,
    reserveMet: reserveMet(row.current_price, row.reserve_price),
  };
}
export type LiveAuction = ReturnType<typeof toLive>;

/** Everything one viewer may see. The reserve amount is only for the seller and admins. */
export function toView(row: any, viewer: Viewer) {
  return {
    ...toLive(row),
    title: row.title,
    description: row.description,
    category: row.category,
    condition: row.condition,
    photos: row.photos,
    sellerId: row.seller_id,
    sellerName: row.seller_name,
    startingPrice: row.starting_price,
    hasReserve: row.reserve_price !== null,
    myMaxBid: row.my_max_bid ?? null,
    ...((viewer.role === 'admin' || viewer.id === row.seller_id) && { reservePrice: row.reserve_price }),
  };
}

export async function getLive(db: Db, id: string): Promise<LiveAuction> {
  const { rows } = await db.query(`${SELECT_AUCTION} WHERE a.id = $1`, [id]);
  return toLive(rows[0]);
}

export async function getAuction(id: string, viewer: Viewer) {
  const { rows } = await pool.query(
    `SELECT v.*, (SELECT amount FROM max_bids m WHERE m.auction_id = v.id AND m.bidder_id = $2) AS my_max_bid
     FROM (${SELECT_AUCTION} WHERE a.id = $1) v`,
    [id, viewer.id],
  );
  if (!rows[0]) throw new AppError(404, 'auction_not_found', 'Auction not found');
  return toView(rows[0], viewer);
}

/** Newest first. The row id is the order in which the server accepted the bids. */
export async function getBids(auctionId: string, includeCancelled: boolean): Promise<PublicBid[]> {
  const { rows } = await pool.query(
    `${SELECT_BIDS} WHERE b.auction_id = $1 AND (b.status = 'valid' OR $2) ORDER BY b.id DESC LIMIT 200`,
    [auctionId, includeCancelled],
  );
  return rows;
}

export async function getBidsByIds(db: Db, ids: number[]): Promise<PublicBid[]> {
  if (!ids.length) return [];
  const { rows } = await db.query(`${SELECT_BIDS} WHERE b.id = ANY($1::bigint[]) ORDER BY b.id`, [ids]);
  return rows;
}
