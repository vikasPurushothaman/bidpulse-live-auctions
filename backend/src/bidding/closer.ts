import { getLive, type LiveAuction } from '../auction-view.js';
import { inTransaction, pool } from '../db.js';
import { publish } from '../events.js';
import { logger } from '../logger.js';
import { startSale } from '../payments/sales.js';
import { reserveMet } from './rules.js';

/** Marks auctions as live once their start time has passed. */
export async function openDueAuctions(): Promise<string[]> {
  const { rows } = await pool.query(
    `UPDATE auctions SET status = 'live', version = version + 1
     WHERE status = 'scheduled' AND start_at <= clock_timestamp() RETURNING id`,
  );
  for (const { id } of rows) {
    publish({ type: 'opened', auction: await getLive(pool, id), newBids: [], cancelledBidIds: [], extended: false });
  }
  return rows.map((r) => r.id);
}

/** Closes one auction whose time is up, or returns null if there is none. */
async function closeNext(): Promise<LiveAuction | null> {
  const closed = await inTransaction(async (db) => {
    // SKIP LOCKED: if the other server (or a last bid) holds this auction, move on. The next tick sees it.
    const { rows } = await db.query(
      `SELECT id, current_price, reserve_price, leader_id FROM auctions
       WHERE status IN ('scheduled', 'live') AND ends_at <= clock_timestamp()
       ORDER BY ends_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    const auction = rows[0];
    if (!auction) return null;
    const sold = auction.leader_id !== null && reserveMet(auction.current_price, auction.reserve_price);
    await db.query('UPDATE auctions SET status = $2, winner_id = $3, version = version + 1 WHERE id = $1', [
      auction.id,
      sold ? 'sold' : 'unsold',
      sold ? auction.leader_id : null,
    ]);
    await startSale(db, auction.id, sold ? auction.leader_id : null);
    return getLive(db, auction.id);
  });
  if (closed) publish({ type: 'closed', auction: closed, newBids: [], cancelledBidIds: [], extended: false });
  return closed;
}

export async function closeDueAuctions(): Promise<LiveAuction[]> {
  const closed: LiveAuction[] = [];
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
      for (const { id, status, currentPrice, winnerId } of await closeDueAuctions()) {
        logger.info({ auctionId: id, status, price: currentPrice, winnerId }, 'auction closed');
      }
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
