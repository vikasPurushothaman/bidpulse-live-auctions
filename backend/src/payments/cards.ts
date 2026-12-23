import type { Pool, PoolClient } from 'pg';
import { pool } from '../db.js';

export type Card = {
  provider: 'mock' | 'stripe';
  customerRef: string | null;
  paymentMethod: string;
  brand: string;
  last4: string;
};

export async function getCard(userId: string): Promise<Card | null> {
  const { rows } = await pool.query(
    `SELECT provider, customer_ref AS "customerRef", payment_method AS "paymentMethod", brand, last4 FROM cards WHERE user_id = $1`,
    [userId],
  );
  return rows[0] ?? null;
}

export async function saveCard(userId: string, card: Card): Promise<void> {
  await pool.query(
    `INSERT INTO cards (user_id, provider, customer_ref, payment_method, brand, last4) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE SET provider = $2, customer_ref = $3, payment_method = $4, brand = $5, last4 = $6, updated_at = now()`,
    [userId, card.provider, card.customerRef, card.paymentMethod, card.brand, card.last4],
  );
}

// Same last digits as Stripe's own test cards for "works" and "declined when charged".
export const mockCards = {
  works: { provider: 'mock', customerRef: null, paymentMethod: 'works', brand: 'visa', last4: '4242' },
  declined: { provider: 'mock', customerRef: null, paymentMethod: 'declined', brand: 'visa', last4: '0341' },
} as const satisfies Record<string, Card>;

/** Gives demo accounts and bots a pretend card, unless they already have one. */
export const giveMockCards = (db: Pool | PoolClient, userIds: string[]) =>
  db.query(
    `INSERT INTO cards (user_id, provider, payment_method, brand, last4)
     SELECT unnest($1::uuid[]), 'mock', 'works', 'visa', '4242' ON CONFLICT (user_id) DO NOTHING`,
    [userIds],
  );
