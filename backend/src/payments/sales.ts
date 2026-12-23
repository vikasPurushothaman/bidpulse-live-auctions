// What happens after an auction ends: charge the winner, or offer the item to the next bidder.
// Every step locks the auction first, so two steps can never run at the same time.
import type { PoolClient } from 'pg';
import { config } from '../config.js';
import { inTransaction, pool } from '../db.js';
import { AppError } from '../errors.js';
import { getCard } from './cards.js';
import { chargeCard, type ChargeResult } from './provider.js';

export type EmailType = 'won' | 'receipt' | 'payout' | 'payment_failed' | 'second_chance' | 'sale_failed' | 'relist';

/** Saves an email to send, in the same transaction as the change it is about. The worker sends it. */
const notify = (db: PoolClient, userId: string, auctionId: string, type: EmailType, payload: object = {}) =>
  db.query('INSERT INTO notifications (user_id, auction_id, type, payload) VALUES ($1, $2, $3, $4)', [
    userId, auctionId, type, JSON.stringify(payload),
  ]);

async function lockAuction(db: PoolClient, auctionId: string) {
  const { rows } = await db.query(
    `SELECT a.id, a.reserve_price, a.current_price, i.seller_id FROM auctions a JOIN items i ON i.id = a.item_id
     WHERE a.id = $1 FOR UPDATE OF a`,
    [auctionId],
  );
  return rows[0];
}

/** Runs inside the transaction that closes the auction, so a sale can never be forgotten. */
export async function startSale(db: PoolClient, auctionId: string, winnerId: string | null): Promise<void> {
  const auction = await lockAuction(db, auctionId);
  if (winnerId === null) return void (await notify(db, auction.seller_id, auctionId, 'relist'));
  await db.query(`INSERT INTO payments (auction_id, bidder_id, amount, status) VALUES ($1, $2, $3, 'pending')`, [
    auctionId, winnerId, auction.current_price,
  ]);
  await notify(db, winnerId, auctionId, 'won', { amount: auction.current_price });
}

export const feeFor = (amount: number) => Math.round((amount * config.PLATFORM_FEE_PERCENT) / 100);

/** Charges one payment. Safe to run twice: the key is fixed, and only a pending payment is changed. */
export async function chargePayment(paymentId: number, charge: typeof chargeCard = chargeCard): Promise<void> {
  const { rows } = await pool.query(
    `SELECT p.auction_id, p.bidder_id, p.amount, i.title FROM payments p
     JOIN auctions a ON a.id = p.auction_id JOIN items i ON i.id = a.item_id WHERE p.id = $1 AND p.status = 'pending'`,
    [paymentId],
  );
  const payment = rows[0];
  if (!payment) return;
  const card = await getCard(payment.bidder_id);
  // No lock is held while we wait for Stripe.
  const result: ChargeResult = card
    ? await charge(card, { key: `bidpulse-${payment.auction_id}-${paymentId}`, amount: payment.amount, description: payment.title })
    : { ok: false, reason: 'There is no saved card.' };

  await inTransaction(async (db) => {
    const auction = await lockAuction(db, payment.auction_id);
    const done = await db.query(
      `UPDATE payments SET status = $2, provider_ref = $3, reason = $4, updated_at = now() WHERE id = $1 AND status = 'pending'`,
      [paymentId, result.ok ? 'succeeded' : 'failed', result.ok ? result.ref : null, result.ok ? null : result.reason],
    );
    if (!done.rowCount) return;
    if (result.ok) {
      const facts = { paymentId, amount: payment.amount, fee: feeFor(payment.amount), card: `${card!.brand} ending in ${card!.last4}` };
      await notify(db, payment.bidder_id, payment.auction_id, 'receipt', facts);
      await notify(db, auction.seller_id, payment.auction_id, 'payout', facts);
    } else {
      await notify(db, payment.bidder_id, payment.auction_id, 'payment_failed', { amount: payment.amount, reason: result.reason });
      await offerToNext(db, auction);
    }
  });
}

/** Offers the item to the best bidder who was not asked yet, at their own highest bid. */
async function offerToNext(db: PoolClient, auction: any): Promise<void> {
  const { rows } = await db.query(
    `SELECT b.bidder_id, max(b.amount) AS amount FROM bids b JOIN users u ON u.id = b.bidder_id
     WHERE b.auction_id = $1 AND b.status = 'valid' AND u.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.auction_id = $1 AND p.bidder_id = b.bidder_id)
     GROUP BY b.bidder_id HAVING max(b.amount) >= $2
     ORDER BY amount DESC, min(b.id) LIMIT 1`,
    [auction.id, auction.reserve_price ?? 0],
  );
  const next = rows[0];
  if (!next) return void (await notify(db, auction.seller_id, auction.id, 'sale_failed'));
  const offer = await db.query(
    `INSERT INTO payments (auction_id, bidder_id, amount, status, offer_expires_at)
     VALUES ($1, $2, $3, 'offered', now() + make_interval(secs => $4)) RETURNING offer_expires_at`,
    [auction.id, next.bidder_id, next.amount, config.OFFER_MINUTES * 60],
  );
  await notify(db, next.bidder_id, auction.id, 'second_chance', { amount: next.amount, expiresAt: offer.rows[0].offer_expires_at });
}

async function endOffer(paymentId: number, status: 'refused' | 'expired', bidderId: string | null): Promise<boolean> {
  return inTransaction(async (db) => {
    const found = await db.query('SELECT auction_id FROM payments WHERE id = $1', [paymentId]);
    if (!found.rows[0]) return false;
    const auction = await lockAuction(db, found.rows[0].auction_id);
    const done = await db.query(
      `UPDATE payments SET status = $2, updated_at = now()
       WHERE id = $1 AND status = 'offered' AND ($3::uuid IS NULL OR bidder_id = $3) AND ($2 = 'refused' OR offer_expires_at <= now())`,
      [paymentId, status, bidderId],
    );
    if (done.rowCount) await offerToNext(db, auction);
    return done.rowCount === 1;
  });
}

const gone = () => new AppError(409, 'offer_closed', 'This offer is no longer open');

export const expireOffer = (paymentId: number) => endOffer(paymentId, 'expired', null);

export async function refuseOffer(paymentId: number, bidderId: string): Promise<void> {
  if (!(await endOffer(paymentId, 'refused', bidderId))) throw gone();
}

/** The buyer says yes: from now on it is a normal payment, and the worker charges it. */
export async function acceptOffer(paymentId: number, bidderId: string): Promise<void> {
  if (!(await getCard(bidderId))) throw new AppError(409, 'card_required', 'Save a card first');
  const { rowCount } = await pool.query(
    `UPDATE payments SET status = 'pending', updated_at = now()
     WHERE id = $1 AND bidder_id = $2 AND status = 'offered' AND offer_expires_at > now()`,
    [paymentId, bidderId],
  );
  if (!rowCount) throw gone();
}
