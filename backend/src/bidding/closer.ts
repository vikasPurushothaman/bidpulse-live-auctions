import { inTransaction, pool } from '../db.js';
import { logger } from '../logger.js';
import { reserveMet } from './rules.js';

export type ClosedAuction = {
  auctionId: string;
  status: 'sold' | 'unsold';
  price: number | null;
  winnerId: string | null;
};

/** Marks auctions as live once their start time has passed. */
export async function openDueAuctions(): Promise<string[]> {
  const { rows } = await pool.query(
    `UPDATE auctions SET status = 'live'
     WHERE status = 'scheduled' AND start_at <= clock_timestamp() RETURNING id`,
  );
  return rows.map((r) => r.id);
}

/** Closes one auction whose time is up, or returns null if there is none. */
async function closeNext(): Promise<ClosedAuction | null> {
  return inTransaction(async (db) => {
    // SKIP LOCKED: if the other server (or a last bid) holds this auction, move on. The next tick sees it.
    const { rows } = await db.query(
      `SELECT id, current_price, reserve_price, leader_id FROM auctions
       WHERE status IN ('scheduled', 'live') AND ends_at <= clock_timestamp()
       ORDER BY ends_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    const auction = rows[0];
    if (!auction) return null;
    const sold = auction.leader_id !== null && reserveMet(auction.current_price, auction.reserve_price);
    const closed: ClosedAuction = {
      auctionId: auction.id,
      status: sold ? 'sold' : 'unsold',
      price: auction.current_price,
      winnerId: sold ? auction.leader_id : null,
    };
    await db.query('UPDATE auctions SET status = $2, winner_id = $3 WHERE id = $1', [
      closed.auctionId,
      closed.status,
      closed.winnerId,
    ]);
    return closed;
  });
}

export async function closeDueAuctions(): Promise<ClosedAuction[]> {
  const closed: ClosedAuction[] = [];
  for (let next = await closeNext(); next; next = await closeNext()) closed.push(next);
  return closed;
}

/** Runs on every server, once a second. Returns a function that stops it and waits for the last run. */
export function startCloser(): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout;
  let running: Promise<void> = Promise.resolve();

  const tick = async () => {
    try {
      for (const auctionId of await openDueAuctions()) logger.info({ auctionId }, 'auction opened');
      for (const auction of await closeDueAuctions()) logger.info(auction, 'auction closed');
    } catch (err) {
      logger.error({ err }, 'closer failed; trying again in a second');
    }
    if (!stopped) schedule();
  };
  const schedule = () => {
    timer = setTimeout(() => (running = tick()), 1000);
  };
  schedule();

  return () => {
    stopped = true;
    clearTimeout(timer);
    return running;
  };
}
