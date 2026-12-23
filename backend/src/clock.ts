import { pool } from './db.js';
import { logger } from './logger.js';

let offset = 0;

/** The database clock decides when auctions end, so each server measures how far its own clock is from it. */
async function measure(): Promise<void> {
  const t0 = Date.now();
  const { rows } = await pool.query('SELECT clock_timestamp() AS now');
  offset = rows[0].now.getTime() - (t0 + Date.now()) / 2;
}

export const serverNow = () => Date.now() + offset;

export async function startClock(): Promise<() => void> {
  await measure();
  const timer = setInterval(() => measure().catch((err) => logger.warn({ err }, 'clock check failed')), 30_000);
  return () => clearInterval(timer);
}
