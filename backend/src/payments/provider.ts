import Stripe from 'stripe';
import { config } from '../config.js';
import type { Card } from './cards.js';

export type Charge = { key: string; amount: number; description: string };
/** A decline is a normal answer. Anything unclear (no network, Stripe is down) is thrown, and tried again later. */
export type ChargeResult = { ok: true; ref: string } | { ok: false; reason: string };

/** Null without test keys: then only pretend cards can be saved. */
export const stripe =
  config.STRIPE_SECRET_KEY && config.STRIPE_PUBLISHABLE_KEY
    ? new Stripe(config.STRIPE_SECRET_KEY, { maxNetworkRetries: 2, timeout: 10_000 })
    : null;

export type StripeCharges = { paymentIntents: Pick<Stripe['paymentIntents'], 'create'> };

export async function chargeCard(card: Card, charge: Charge, client: StripeCharges | null = stripe): Promise<ChargeResult> {
  if (card.provider === 'mock') {
    return card.paymentMethod === 'works'
      ? { ok: true, ref: `mock_${charge.key}` }
      : { ok: false, reason: 'Your card was declined.' };
  }
  if (!client) throw new Error('This card was saved with Stripe, but the Stripe keys are missing');
  try {
    const intent = await client.paymentIntents.create(
      {
        amount: charge.amount,
        currency: 'usd',
        customer: card.customerRef!,
        payment_method: card.paymentMethod,
        allowed_payment_method_types: ['card'],
        off_session: true, // the buyer is not at the screen
        confirm: true,
        description: charge.description,
      },
      // The same key always means the same payment, so a retry can never charge twice.
      { idempotencyKey: charge.key },
    );
    if (intent.status === 'succeeded') return { ok: true, ref: intent.id };
    if (intent.status === 'processing') throw new Error('Stripe is still processing this payment');
    return { ok: false, reason: 'The bank wants the buyer to confirm this payment.' };
  } catch (err) {
    if (err instanceof Stripe.errors.StripeCardError) return { ok: false, reason: err.message };
    throw err;
  }
}
