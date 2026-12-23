import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../auth.js';
import { config } from '../config.js';
import { pool } from '../db.js';
import { AppError } from '../errors.js';
import { getCard, mockCards, saveCard, type Card } from './cards.js';
import { stripe } from './provider.js';
import { acceptOffer, feeFor, refuseOffer } from './sales.js';

export const paymentsRouter = Router();
paymentsRouter.use(requireAuth);

/** While a card is being charged, a retry must use the same card. */
async function requireNoOpenPayment(userId: string): Promise<void> {
  const { rowCount } = await pool.query(`SELECT 1 FROM payments WHERE bidder_id = $1 AND status = 'pending'`, [userId]);
  if (rowCount) throw new AppError(409, 'payment_running', 'A payment is running right now. Please try again in a moment');
}

const publicCard = (card: Card | null) => card && { brand: card.brand, last4: card.last4, pretend: card.provider === 'mock' };

paymentsRouter.get('/card', requireRole('bidder'), async (req, res) => {
  const card = await getCard(req.user!.id);
  res.json({ card: publicCard(card), stripeKey: stripe ? config.STRIPE_PUBLISHABLE_KEY : null });
});

/** Without Stripe keys: choose a pretend card that works, or one that is declined. */
paymentsRouter.put('/card/pretend', requireRole('bidder'), async (req, res) => {
  if (stripe) throw new AppError(409, 'stripe_active', 'Stripe is set up, so please save a Stripe test card');
  const { kind } = z.object({ kind: z.enum(['works', 'declined']) }).parse(req.body);
  await requireNoOpenPayment(req.user!.id);
  await saveCard(req.user!.id, mockCards[kind]);
  res.json({ card: publicCard(mockCards[kind]) });
});

const needStripe = () => {
  if (!stripe) throw new AppError(409, 'stripe_off', 'Stripe is not set up');
  return stripe;
};

/** Step 1: Stripe gives a secret, and the browser sends the card straight to Stripe with it. */
paymentsRouter.post('/card/setup', requireRole('bidder'), async (req, res) => {
  const client = needStripe();
  const { rows } = await pool.query('SELECT stripe_customer FROM users WHERE id = $1', [req.user!.id]);
  let customer: string | null = rows[0]?.stripe_customer ?? null;
  if (!customer) {
    // Only our own id goes to Stripe, no name and no email.
    const made = await client.customers.create({ metadata: { bidpulseUser: req.user!.id } }, { idempotencyKey: `customer-${req.user!.id}` });
    customer = made.id;
    await pool.query('UPDATE users SET stripe_customer = $2 WHERE id = $1', [req.user!.id, customer]);
  }
  const intent = await client.setupIntents.create({ customer, usage: 'off_session', allowed_payment_method_types: ['card'] });
  res.json({ clientSecret: intent.client_secret });
});

/** Step 2: we ask Stripe itself whether it worked, and never believe the browser. */
paymentsRouter.post('/card/confirm', requireRole('bidder'), async (req, res) => {
  const client = needStripe();
  const { setupIntentId } = z.object({ setupIntentId: z.string().regex(/^seti_\w+$/) }).parse(req.body);
  const [intent, { rows }] = await Promise.all([
    client.setupIntents.retrieve(setupIntentId, { expand: ['payment_method'] }),
    pool.query('SELECT stripe_customer FROM users WHERE id = $1', [req.user!.id]),
  ]);
  const method = intent.payment_method;
  const customer = typeof intent.customer === 'string' ? intent.customer : intent.customer?.id;
  if (intent.status !== 'succeeded' || !customer || customer !== rows[0]?.stripe_customer || !method || typeof method === 'string' || !method.card) {
    throw new AppError(400, 'card_not_saved', 'The card was not saved. Please try again');
  }
  const card: Card = { provider: 'stripe', customerRef: customer, paymentMethod: method.id, brand: method.card.brand, last4: method.card.last4 };
  await requireNoOpenPayment(req.user!.id);
  await saveCard(req.user!.id, card);
  res.json({ card: publicCard(card) });
});

/** Bidders see what they buy, sellers see what they sold. */
paymentsRouter.get('/', requireRole('bidder', 'seller'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT p.id, p.auction_id AS "auctionId", i.title, p.amount, p.status, p.reason, p.offer_expires_at AS "offerExpiresAt",
            p.updated_at AS "updatedAt", b.name AS "buyerName", p.bidder_id = a.winner_id AS "isWinner"
     FROM payments p JOIN auctions a ON a.id = p.auction_id JOIN items i ON i.id = a.item_id JOIN users b ON b.id = p.bidder_id
     WHERE CASE WHEN $2 = 'seller' THEN i.seller_id = $1 ELSE p.bidder_id = $1 END
     ORDER BY p.status = 'offered' DESC, p.id DESC LIMIT 100`,
    [req.user!.id, req.user!.role],
  );
  const forSeller = req.user!.role === 'seller';
  res.json({
    payments: rows.map(({ reason, ...p }) =>
      // Why a card was declined is private to its owner.
      forSeller ? { ...p, fee: feeFor(p.amount), payout: p.amount - feeFor(p.amount) } : { ...p, reason },
    ),
  });
});

const offerId = (params: unknown) => z.object({ id: z.coerce.number().int().positive() }).parse(params).id;

paymentsRouter.post('/:id/accept', requireRole('bidder'), async (req, res) => {
  await acceptOffer(offerId(req.params), req.user!.id);
  res.json({ ok: true });
});
paymentsRouter.post('/:id/refuse', requireRole('bidder'), async (req, res) => {
  await refuseOffer(offerId(req.params), req.user!.id);
  res.json({ ok: true });
});
