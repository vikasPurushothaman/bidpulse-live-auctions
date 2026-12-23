import { Queue, Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { signToken, type Role } from '../src/auth.js';
import { relistTip, writeEmail, type Email, type EmailFacts } from '../src/automation/emails.js';
import { findWork, runJob } from '../src/automation/jobs.js';
import { closeDueAuctions } from '../src/bidding/closer.js';
import { placeBid } from '../src/bidding/service.js';
import { config } from '../src/config.js';
import { pool } from '../src/db.js';
import { getCard, mockCards, saveCard, type Card } from '../src/payments/cards.js';
import { chargeCard } from '../src/payments/provider.js';
import { chargePayment } from '../src/payments/sales.js';

const app = createApp();
type Person = { id: string; role: Role; email: string };
let seller: Person, ann: Person, ben: Person, cat: Person;
let auctionId: string;
let outbox: { to: string; email: Email }[];

async function person(role: Role): Promise<Person> {
  const { rows } = await pool.query(`INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, $3, 'x') RETURNING id, role, email`, [
    `${randomUUID()}@test.com`, `Test ${role}`, role,
  ]);
  return rows[0];
}
async function newAuction(reserve: number | null = null): Promise<string> {
  const item = await pool.query(`INSERT INTO items (seller_id, title, category, condition) VALUES ($1, 'Blue vase', 'Other', 'Good') RETURNING id`, [seller.id]);
  const { rows } = await pool.query(
    `INSERT INTO auctions (item_id, status, start_at, ends_at, max_end_at, starting_price, reserve_price)
     VALUES ($1, 'live', now() - interval '1 hour', now() + interval '1 hour', now() + interval '1 hour', 10000, $2) RETURNING id`,
    [item.rows[0].id, reserve],
  );
  return rows[0].id;
}
const bid = (who: Person, amount: number) => placeBid({ auctionId, bidderId: who.id, bidId: randomUUID(), amount });
async function close(): Promise<void> {
  await pool.query('UPDATE auctions SET ends_at = now(), max_end_at = now() WHERE id = $1', [auctionId]);
  await closeDueAuctions();
}
const payments = async () =>
  (await pool.query('SELECT id, bidder_id, amount, status, reason FROM payments WHERE auction_id = $1 ORDER BY id', [auctionId])).rows;
const story = async () => (await payments()).map((p) => `${{ [ann.id]: 'ann', [ben.id]: 'ben', [cat.id]: 'cat' }[p.bidder_id as string]} ${p.amount / 100} ${p.status}`);
/** Does all waiting work of this auction, like the worker, until nothing is left. */
async function work(): Promise<void> {
  for (let round = 0; round < 10; round++) {
    const mine = await pool.query(
      `SELECT 'email' AS kind, id FROM notifications WHERE auction_id = $1 UNION ALL SELECT 'charge', id FROM payments WHERE auction_id = $1
       UNION ALL SELECT 'expire', id FROM payments WHERE auction_id = $1`,
      [auctionId],
    );
    const keys = new Set(mine.rows.map((r) => `${r.kind}-${r.id}`));
    const jobs = (await findWork()).filter((j) => keys.has(`${j.kind}-${j.id}`));
    if (!jobs.length) return;
    for (const job of jobs) await runJob(job, async (to, email) => outbox.push({ to, email }));
  }
  throw new Error('the work never ends');
}
const subjects = (who: Person) => outbox.filter((m) => m.to === who.email).map((m) => m.email.subject);
const call = (who: Person, method: 'get' | 'post' | 'put', path: string, body?: object) =>
  request(app)[method](`/api/payments${path}`).set('Authorization', `Bearer ${signToken(who)}`).send(body);

beforeEach(async () => {
  [seller, ann, ben, cat] = (await Promise.all([person('seller'), person('bidder'), person('bidder'), person('bidder')])) as [Person, Person, Person, Person];
  for (const who of [ann, ben, cat]) await saveCard(who.id, mockCards.works);
  auctionId = await newAuction();
  outbox = [];
});
afterAll(() => pool.end());

describe('after an auction', () => {
  it('charges the winner, and sends an invoice and a payout summary', async () => {
    await bid(ann, 10000);
    await bid(ben, 50000);
    await close();
    expect(await story()).toEqual(['ben 500 pending']);
    await work();
    expect(await story()).toEqual(['ben 500 succeeded']);
    expect(subjects(ben)[0]).toBe('You won: Blue vase');
    expect(subjects(ben)[1]).toMatch(/^Invoice INV-\d{6}: Blue vase$/);
    expect(subjects(ann)).toEqual([]);
    const payout = outbox.find((m) => m.to === seller.email)!.email.text;
    expect(payout).toContain('Sale price: $500');
    expect(payout).toContain('Our fee (10%): -$50');
    expect(payout).toContain('Your payout: $450');
  });

  it('offers it to the next bidder at their own highest bid when the card is declined', async () => {
    await saveCard(ben.id, mockCards.declined);
    await bid(cat, 10000);
    await bid(ann, 45000);
    await bid(ben, 50000);
    await close();
    await work();
    expect(await story()).toEqual(['ben 500 failed', 'ann 450 offered']);
    expect(subjects(ben)).toContain('Payment failed: Blue vase');
    expect(subjects(ann)).toEqual(['You can still get it: Blue vase']);

    const offer = (await payments())[1];
    expect((await call(cat, 'post', `/${offer.id}/accept`)).status).toBe(409); // not Cat's offer
    expect((await call(ann, 'post', `/${offer.id}/accept`)).status).toBe(200);
    expect((await call(ann, 'post', `/${offer.id}/accept`)).status).toBe(409); // once is enough
    await work();
    expect(await story()).toEqual(['ben 500 failed', 'ann 450 succeeded']);
    expect((await pool.query('SELECT winner_id FROM auctions WHERE id = $1', [auctionId])).rows[0].winner_id).toBe(ben.id); // bidding history stays true
  });

  it('goes down the list when offers are refused or run out, and then tells the seller', async () => {
    await saveCard(ben.id, mockCards.declined);
    await bid(cat, 10000);
    await bid(ann, 45000);
    await bid(ben, 50000);
    await close();
    await work();
    await call(ann, 'post', `/${(await payments())[1].id}/refuse`);
    expect(await story()).toEqual(['ben 500 failed', 'ann 450 refused', 'cat 100 offered']);
    await work();
    expect(await story()).toHaveLength(3); // the offer still has time
    await pool.query(`UPDATE payments SET offer_expires_at = now() - interval '1 second' WHERE auction_id = $1 AND status = 'offered'`, [auctionId]);
    expect((await call(cat, 'post', `/${(await payments())[2].id}/accept`)).status).toBe(409);
    await work();
    expect(await story()).toEqual(['ben 500 failed', 'ann 450 refused', 'cat 100 expired']);
    expect(subjects(seller)).toEqual(['Not paid: Blue vase']);
  });

  it('never offers below the reserve price, or to a suspended account', async () => {
    auctionId = await newAuction(40000);
    await saveCard(ben.id, mockCards.declined);
    await bid(cat, 30000);
    await bid(ann, 45000);
    await bid(ben, 50000);
    await close();
    await pool.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [ann.id]);
    await work();
    expect(await story()).toEqual(['ben 500 failed']);
    expect(subjects(seller)).toEqual(['Not paid: Blue vase']);
  });

  it('charges once, even when the same job runs many times at once', async () => {
    await bid(ben, 50000);
    await close();
    const [payment] = await payments();
    const keys: string[] = [];
    const slow: typeof chargeCard = async (_card, { key }) => {
      keys.push(key);
      await new Promise((r) => setTimeout(r, 30));
      return { ok: true, ref: 'x' };
    };
    await Promise.all(Array.from({ length: 5 }, () => chargePayment(payment.id, slow)));
    expect(new Set(keys).size).toBe(1); // the same key: Stripe sees one payment
    await chargePayment(payment.id, slow);
    expect(keys.length).toBeLessThanOrEqual(5); // paid already: not even asked again
    await work();
    expect(subjects(ben).filter((s) => s.startsWith('Invoice'))).toHaveLength(1);
    expect(subjects(seller)).toHaveLength(1);
  });

  it('keeps the payment waiting when Stripe cannot be reached', async () => {
    await bid(ben, 50000);
    await close();
    const [payment] = await payments();
    await expect(chargePayment(payment.id, async () => { throw new Error('no network'); })).rejects.toThrow('no network');
    expect(await story()).toEqual(['ben 500 pending']);
    await work();
    expect(await story()).toEqual(['ben 500 succeeded']);
  });

  it('sends an email again if sending failed', async () => {
    await close();
    const [job] = (await findWork()).filter((j) => j.kind === 'email').slice(-1);
    await expect(runJob(job!, async () => { throw new Error('mail server is down'); })).rejects.toThrow();
    await work();
    expect(subjects(seller)).toEqual(['Not sold: Blue vase']);
    await work();
    expect(outbox).toHaveLength(1);
  });

  it('cannot have two buyers for one item: the database refuses', async () => {
    await bid(ben, 50000);
    await close();
    await expect(pool.query(`INSERT INTO payments (auction_id, bidder_id, amount, status) VALUES ($1, $2, 1, 'pending')`, [auctionId, ann.id])).rejects.toThrow('payments_one_buyer');
  });
});

describe('cards', () => {
  it('needs a card before bidding', async () => {
    const dan = await person('bidder');
    config.REQUIRE_CARD = true;
    try {
      await expect(bid(dan, 10000)).rejects.toMatchObject({ code: 'card_required' });
      expect((await call(dan, 'get', '/card')).body).toEqual({ card: null, stripeKey: null });
      expect((await call(dan, 'put', '/card/pretend', { kind: 'works' })).body.card).toEqual({ brand: 'visa', last4: '4242', pretend: true });
      await bid(dan, 10000);
    } finally {
      config.REQUIRE_CARD = false;
    }
  });

  it('cannot be changed while a payment is running', async () => {
    await bid(ben, 50000);
    await close();
    expect((await call(ben, 'put', '/card/pretend', { kind: 'declined' })).body.error.code).toBe('payment_running');
    expect((await getCard(ben.id))!.paymentMethod).toBe('works');
  });

  it('shows each person only their own payments, and hides decline reasons from the seller', async () => {
    await saveCard(ben.id, mockCards.declined);
    await bid(ben, 50000);
    await close();
    await work();
    expect((await call(ben, 'get', '')).body.payments).toMatchObject([{ status: 'failed', reason: 'Your card was declined.', isWinner: true }]);
    expect((await call(ann, 'get', '')).body.payments).toEqual([]);
    const [sale] = (await call(seller, 'get', '')).body.payments;
    expect(sale).toMatchObject({ amount: 50000, fee: 5000, payout: 45000 });
    expect(sale).not.toHaveProperty('reason');
    expect((await call(seller, 'get', '/card')).status).toBe(403);
  });
});

describe('Stripe answers', () => {
  const card: Card = { provider: 'stripe', customerRef: 'cus_1', paymentMethod: 'pm_1', brand: 'visa', last4: '4242' };
  const order = { key: 'k1', amount: 45000, description: 'Vase' };
  const fake = (answer: () => unknown) => {
    const calls: unknown[][] = [];
    return { calls, client: { paymentIntents: { create: async (...args: unknown[]) => (calls.push(args), answer()) } } as any };
  };

  it('sends the amount in cents, off-session, with a fixed key', async () => {
    const { calls, client } = fake(() => ({ status: 'succeeded', id: 'pi_1' }));
    expect(await chargeCard(card, order, client)).toEqual({ ok: true, ref: 'pi_1' });
    expect(calls[0]).toMatchObject([{ amount: 45000, currency: 'usd', customer: 'cus_1', payment_method: 'pm_1', off_session: true, confirm: true }, { idempotencyKey: 'k1' }]);
  });
  it('treats a declined card as an answer', async () => {
    const { client } = fake(() => { throw new Stripe.errors.StripeCardError({ type: 'card_error', message: 'Your card was declined.' } as any); });
    expect(await chargeCard(card, order, client)).toEqual({ ok: false, reason: 'Your card was declined.' });
  });
  it('treats "the buyer must confirm" as not paid', async () => {
    expect(await chargeCard(card, order, fake(() => ({ status: 'requires_action' })).client)).toMatchObject({ ok: false });
  });
  it('throws when the result is unclear, so it is tried again', async () => {
    const { client } = fake(() => { throw new Stripe.errors.StripeConnectionError({ message: 'timeout' } as any); });
    await expect(chargeCard(card, order, client)).rejects.toThrow('timeout');
    await expect(chargeCard(card, order, null)).rejects.toThrow('keys are missing');
  });
});

it('the job queue really connects to Redis and runs a job', async () => {
  const connection = { url: config.REDIS_URL };
  const name = `test-${randomUUID()}`;
  const queue = new Queue(name, { connection });
  const done = new Promise<number>((resolve) => {
    const worker = new Worker(name, async (job) => job.data.id, { connection });
    worker.on('completed', (_job, id) => void worker.close().then(() => resolve(id)));
  });
  await queue.add('x', { id: 7 });
  expect(await done).toBe(7);
  await queue.obliterate({ force: true });
  await queue.close();
});

describe('emails', () => {
  const facts: EmailFacts = {
    type: 'receipt', name: 'Ann', title: '<b>Vase</b>', auctionId: 'a1', sellerName: 'Sam', startingPrice: 10000, highestBid: null,
    payload: { paymentId: 7, amount: 123450, fee: 12345, card: 'visa ending in 4242' }, sentOn: new Date('2026-12-23T10:00:00Z'),
  };
  it('writes an invoice, and shows item names as plain text', () => {
    const email = writeEmail(facts);
    expect(email.subject).toBe('Invoice INV-000007: <b>Vase</b>');
    expect(email.html).toContain('$1,234.50');
    expect(email.html).toContain('&#60;b&#62;Vase');
    expect(email.html).not.toContain('<b>Vase');
  });
  it.each([
    [{ startingPrice: 50000, highestBid: 30000 }, 'reserve of $300 or less'],
    [{ startingPrice: 50000, highestBid: null, suggestedStart: 32000 }, 'similar sold items, try starting at $320'],
    [{ startingPrice: 50000, highestBid: null, suggestedStart: 90000 }, '20% lower, at $400'],
  ])('relisting tip %#', (input, expected) => expect(relistTip(input)).toContain(expected));
});
