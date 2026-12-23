import { pool } from '../db.js';
import type { AuctionChange } from '../events.js';
import { logger } from '../logger.js';
import { loadFacts } from './facts.js';
import { ALERT_SCORE, explain, findSignals, totalScore } from './signals.js';

/** Scores every bidder of one auction and saves an alert for the suspicious ones. Safe to run again at any time. */
export async function checkAuction(auctionId: string): Promise<number> {
  let alerts = 0;
  for (const [bidderId, facts] of await loadFacts(auctionId)) {
    const signals = findSignals(facts);
    const score = totalScore(signals);
    if (score < ALERT_SCORE) continue;
    alerts++;
    // An open alert only gets stronger. After an admin decided, it stays as they saw it.
    await pool.query(
      `INSERT INTO fraud_alerts (auction_id, bidder_id, score, signals, explanation) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (auction_id, bidder_id) DO UPDATE
       SET score = EXCLUDED.score, signals = EXCLUDED.signals, explanation = EXCLUDED.explanation
       WHERE fraud_alerts.status = 'open' AND EXCLUDED.score >= fraud_alerts.score`,
      [auctionId, bidderId, score, JSON.stringify(signals), explain(signals)],
    );
  }
  return alerts;
}

/**
 * Checks changed auctions in the background, at most once per interval each, so a bid never waits for it.
 * Both servers may check the same auction. That is harmless: the result is the same row.
 */
export function startFraudWatch(intervalMs: number) {
  const changed = new Set<string>();
  let running = Promise.resolve();
  let busy = false;

  async function run() {
    const ids = [...changed];
    changed.clear();
    for (const id of ids) {
      try {
        await checkAuction(id);
      } catch (err) {
        logger.error({ err, auctionId: id }, 'fraud check failed');
      }
    }
  }
  const timer = setInterval(() => {
    if (busy || !changed.size) return;
    busy = true;
    running = run().finally(() => (busy = false));
  }, intervalMs);

  return {
    onChange: ({ type, auction }: AuctionChange) => {
      if (type !== 'opened') changed.add(auction.id);
    },
    stop: async () => {
      clearInterval(timer);
      await running;
    },
  };
}
