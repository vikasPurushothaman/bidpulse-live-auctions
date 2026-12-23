import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { signToken, type Role } from '../src/auth.js';
import { placeBid, setMaxBid } from '../src/bidding/service.js';
import { pool } from '../src/db.js';
import { checkAuction, startFraudWatch } from '../src/fraud/detector.js';
import { saveDevice } from '../src/fraud/devices.js';
import { readBehaviour } from '../src/fraud/facts.js';
import { ALERT_SCORE, explain, findSignals, totalScore, type BidderFacts } from '../src/fraud/signals.js';
import { onAuctionChange } from '../src/events.js';
import { DEMO_PASSWORD } from '../src/seed.js';

const app = createApp();
type Person = { id: string; role: Role; name: string };
let admin: Person, seller: Person, ann: Person, ben: Person;

async function person(role: Role, ageDays = 100): Promise<Person> {
  const { rows } = await pool.query(
    `INSERT INTO users (email, name, role, password_hash, created_at) VALUES ($1, $2, $3, 'x', now() - make_interval(days => $4)) RETURNING id, role, name`,
    [`${randomUUID()}@test.com`, `${role} ${randomUUID().slice(0, 4)}`, role, ageDays],
  );
  return rows[0];
}
async function auction(options: { reserve?: number; by?: Person; seconds?: number } = {}): Promise<string> {
  const item = await pool.query(`INSERT INTO items (seller_id, title, category, condition) VALUES ($1, 'Vase', 'Other', 'Good') RETURNING id`, [(options.by ?? seller).id]);
  const { rows } = await pool.query(
    `INSERT INTO auctions (item_id, status, start_at, ends_at, max_end_at, starting_price, reserve_price)
     VALUES ($1, 'live', now() - interval '1 minute', now() + interval '1 hour', now() + interval '2 hours', 10000, $2) RETURNING id`,
    [item.rows[0].id, options.reserve ?? null],
  );
  return rows[0].id;
}
const bid = (who: Person, auctionId: string, amount: number) => placeBid({ auctionId, bidderId: who.id, bidId: randomUUID(), amount });
const end = (id: string) =>
  pool.query(`UPDATE auctions SET status = 'sold', winner_id = leader_id, ends_at = now(), max_end_at = now() WHERE id = $1`, [id]);
const call = (who: Person, method: 'get' | 'post' | 'put', path: string, body?: object) =>
  request(app)[method](`/api${path}`).set('Authorization', `Bearer ${signToken(who)}`).send(body);
const alertsOf = async (id: string) => (await pool.query('SELECT * FROM fraud_alerts WHERE auction_id = $1 ORDER BY score DESC', [id])).rows;
/** Ann pushes three of the seller's auctions up and always lets Ben win. */
async function shillThreeTimes(): Promise<string> {
  let id = '';
  for (let i = 0; i < 3; i++) {
    id = await auction();
    await bid(ben, id, 10000);
    await bid(ann, id, 20000);
    await bid(ben, id, 25000);
    await end(id);
  }
  return id;
}

beforeEach(async () => {
  [admin, seller, ann, ben] = (await Promise.all([person('admin'), person('seller'), person('bidder'), person('bidder')])) as [Person, Person, Person, Person];
});
afterAll(() => pool.end());

const honest: BidderFacts = {
  sellerName: 'Sam', accountAgeDays: 100, joined: 5, joinedWithSeller: 1, ended: 5, led: 2, reserveAuctions: 0, stoppedAtReserve: 0,
  priceShare: 0.2, manualBids: 3, smallestRaises: 1, answeredBids: 0, bestBid: 20000, othersMax: null, sharedWithSeller: null, sharedWithBidders: null,
};
const codes = (change: Partial<BidderFacts>) => findSignals({ ...honest, ...change }).map((s) => s.code);

describe('clues', () => {
  it('finds nothing about an ordinary bidder', () => expect(findSignals(honest)).toEqual([]));

  it.each([
    ['one_seller', { joined: 4, joinedWithSeller: 3 }, { joined: 2, joinedWithSeller: 2 }],
    ['pushes_never_wins', { ended: 3, led: 0 }, { ended: 3, led: 0, priceShare: 0.05 }],
    ['stops_at_reserve', { reserveAuctions: 3, stoppedAtReserve: 2 }, { reserveAuctions: 3, stoppedAtReserve: 1 }],
    ['just_under_max', { othersMax: 21000, answeredBids: 3 }, { othersMax: 50000, answeredBids: 3 }],
    ['new_account', { accountAgeDays: 2 }, { accountAgeDays: 8 }],
    ['same_device_as_seller', { sharedWithSeller: 'device' }, {}],
    ['same_network_as_seller', { sharedWithSeller: 'network' }, {}],
    ['linked_bidders', { sharedWithBidders: { kind: 'device', names: ['Zoe'] } }, {}],
    ['tiny_raises', { manualBids: 6, smallestRaises: 6 }, { manualBids: 4, smallestRaises: 4 }],
  ] as [string, Partial<BidderFacts>, Partial<BidderFacts>][])('%s', (code, yes, no) => {
    expect(codes(yes)).toEqual([code]);
    expect(codes(no)).toEqual([]);
    // One clue alone never makes an alert.
    expect(totalScore(findSignals({ ...honest, ...yes }))).toBeLessThan(ALERT_SCORE);
  });

  it('explains every point in plain words', () => {
    const signals = findSignals({ ...honest, joined: 5, joinedWithSeller: 5, ended: 5, led: 0 });
    expect(explain(signals)).toBe(
      'Bids mostly on one seller: 5 of 5 auctions are by Sam. Pushes prices up but rarely wins: won 0 of 5 finished auctions, and caused 20% of the price rise in this one.',
    );
  });

  it('credits a bid with the automatic answer it forced', () => {
    const b = (bidder_id: string, amount: number, is_proxy = false) => ({ bidder_id, amount, is_proxy });
    const seen = readBehaviour(10000, [b('ann', 10000, true), b('ben', 15000), b('ann', 20000, true), b('ben', 30000), b('ann', 35000, true)]);
    expect(seen.get('ben')).toMatchObject({ priceShare: 1, manualBids: 2, smallestRaises: 1, answeredBids: 2, bestBid: 30000 });
    expect(seen.get('ann')).toMatchObject({ priceShare: 0, manualBids: 0 });
  });
});

describe('detector', () => {
  it('flags a shill who uses the same browser as the seller, but not the honest winner', async () => {
    for (const who of [ann, seller]) await saveDevice(who.id, 'device', `shared-${seller.id}`);
    const id = await shillThreeTimes();
    await checkAuction(id);
    const alerts = await alertsOf(id);
    expect(alerts.map((a) => a.bidder_id)).toEqual([ann.id]);
    expect(alerts[0].score).toBe(90);
    expect(alerts[0].explanation).toContain(`same browser as the seller, ${seller.name}`);
    expect(alerts[0].explanation).toContain('3 of 3 auctions');
  });

  it('does not flag someone who loses often but buys from many sellers', async () => {
    let id = '';
    for (let i = 0; i < 4; i++) {
      id = await auction({ by: await person('seller') });
      await bid(ben, id, 10000);
      await bid(ann, id, 20000);
      await bid(ben, id, 25000);
      await end(id);
      await checkAuction(id);
      expect(await alertsOf(id)).toEqual([]);
    }
  });

  it('notices bids that stop at the secret reserve and probe a secret max bid', async () => {
    let id = '';
    for (let i = 0; i < 3; i++) {
      id = await auction({ reserve: 40000 });
      await setMaxBid({ auctionId: id, bidderId: ben.id, amount: 45000 });
      for (const amount of [20000, 30000, 40000]) await bid(ann, id, amount);
      await end(id);
    }
    await checkAuction(id);
    const [alert] = await alertsOf(id);
    expect(alert.signals.map((s: any) => s.code)).toEqual(expect.arrayContaining(['stops_at_reserve', 'just_under_max', 'one_seller', 'pushes_never_wins']));
  });

  it('keeps one alert per bidder and auction, and leaves a decided alert alone', async () => {
    const id = await shillThreeTimes();
    await saveDevice(ann.id, 'network', `n-${seller.id}`);
    await saveDevice(seller.id, 'network', `n-${seller.id}`);
    await checkAuction(id);
    await checkAuction(id);
    const [first, ...rest] = await alertsOf(id);
    expect(rest).toEqual([]);
    expect((await call(admin, 'put', `/admin/alerts/${first.id}`, { status: 'dismissed' })).body.alert).toMatchObject({ status: 'dismissed', reviewedBy: admin.name });
    for (const who of [ann, seller]) await saveDevice(who.id, 'device', `d-${seller.id}`);
    await checkAuction(id);
    expect((await alertsOf(id))[0]).toMatchObject({ status: 'dismissed', score: first.score });
  });

  it('runs by itself after bids, without the bid waiting for it', async () => {
    for (const who of [ann, seller]) await saveDevice(who.id, 'device', `auto-${seller.id}`);
    await shillThreeTimes();
    const id = await auction();
    const watch = startFraudWatch(50);
    const off = onAuctionChange(watch.onChange);
    await bid(ann, id, 10000);
    await expect.poll(async () => (await alertsOf(id)).length, { timeout: 3000 }).toBe(1);
    off();
    await watch.stop();
  });
});

describe('devices', () => {
  const login = (email: string, device: string, address: string) =>
    request(app).post('/api/auth/login').set('X-Device-Id', device).set('X-Forwarded-For', address).send({ email, password: DEMO_PASSWORD });

  it('links accounts used in one browser, and never saves the address itself', async () => {
    const device = randomUUID();
    const { body } = await login('bidder@demo.com', device, '203.0.113.7');
    await login('seller@demo.com', device, '10.0.0.5'); // a private address says nothing
    const { rows } = await pool.query(
      `SELECT u.email, d.kind, d.hash FROM user_devices d JOIN users u ON u.id = d.user_id WHERE u.email IN ('bidder@demo.com', 'seller@demo.com') ORDER BY 1, 2`,
    );
    expect(rows.map((r) => `${r.email} ${r.kind}`)).toEqual(['bidder@demo.com device', 'bidder@demo.com network', 'seller@demo.com device']);
    expect(JSON.stringify(rows)).not.toMatch(/203\.0\.113/);
    const page = await call(admin, 'get', `/admin/users/${body.user.id}`);
    expect(page.body.sharedWith).toMatchObject([{ name: 'Sam Seller', kinds: ['device'] }]);
  });

  it('ignores an address that the visitor made up', async () => {
    await login('bidder2@demo.com', 'not-a-uuid', '198.51.100.1, 192.168.1.4'); // nginx adds the last one
    const { rowCount } = await pool.query(`SELECT 1 FROM user_devices d JOIN users u ON u.id = d.user_id WHERE u.email = 'bidder2@demo.com'`);
    expect(rowCount).toBe(0);
  });
});

describe('admin', () => {
  it('is closed to everyone else', async () => {
    for (const who of [ann, seller]) {
      expect((await call(who, 'get', '/admin/alerts')).status).toBe(403);
      expect((await call(who, 'post', `/admin/users/${ben.id}/suspend`)).status).toBe(403);
    }
    expect((await request(app).get('/api/admin/alerts')).status).toBe(401);
  });

  it('lists alerts with reasons and shows the history of a bidder', async () => {
    for (const who of [ann, seller]) await saveDevice(who.id, 'device', `list-${seller.id}`);
    const id = await shillThreeTimes();
    await checkAuction(id);
    const list = (await call(admin, 'get', '/admin/alerts')).body.alerts;
    expect(list.find((a: any) => a.auctionId === id)).toMatchObject({ bidderName: ann.name, sellerName: seller.name, auctionTitle: 'Vase', status: 'open' });
    const page = (await call(admin, 'get', `/admin/users/${ann.id}`)).body;
    expect(page.auctions).toHaveLength(3);
    expect(page.auctions[0]).toMatchObject({ bids: 1, best: 20000, leading: false, sellerName: seller.name });
    expect(page.alerts).toHaveLength(1);
    expect(JSON.stringify(page)).not.toContain('password');
  });

  it('cancels all bids of one bidder and works the price out again', async () => {
    const id = await auction();
    await bid(ben, id, 10000);
    await setMaxBid({ auctionId: id, bidderId: ann.id, amount: 90000 });
    await bid(ben, id, 30000);
    await bid(ann, id, 50000);
    const res = await call(admin, 'post', `/admin/auctions/${id}/bidders/${ann.id}/cancel-bids`);
    expect(res.status).toBe(200);
    const { rows } = await pool.query('SELECT current_price, leader_id FROM auctions WHERE id = $1', [id]);
    expect(rows[0]).toEqual({ current_price: 30000, leader_id: ben.id });
    expect((await pool.query(`SELECT 1 FROM bids WHERE auction_id = $1 AND bidder_id = $2 AND status = 'valid'`, [id, ann.id])).rowCount).toBe(0);
  });

  it('suspends an account: live bids go, new bids are refused, finished sales stay', async () => {
    const [live, live2, finished] = [await auction(), await auction(), await auction()];
    for (const id of [live, live2, finished]) await bid(ann, id, 20000);
    await end(finished);
    const res = await call(admin, 'post', `/admin/users/${ann.id}/suspend`);
    expect(res.body).toMatchObject({ user: { status: 'suspended' }, auctionsCleaned: 2 });
    const { rows } = await pool.query('SELECT id, leader_id FROM auctions WHERE id = ANY($1)', [[live, live2, finished]]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.leader_id]))).toEqual({ [live]: null, [live2]: null, [finished]: ann.id });
    expect((await call(ann, 'post', `/auctions/${live}/bids`, { bidId: randomUUID(), amount: 30000 })).body.error.code).toBe('suspended');
    await call(admin, 'post', `/admin/users/${ann.id}/reinstate`);
    expect((await call(ann, 'post', `/auctions/${live}/bids`, { bidId: randomUUID(), amount: 30000 })).status).toBe(201);
    expect((await call(admin, 'post', `/admin/users/${admin.id}/suspend`)).status).toBe(404);
  });

  it('also removes a bid that was being saved at the moment of the suspension', async () => {
    const id = await auction();
    const bidId = randomUUID();
    // Pause Ann's bid halfway: another open transaction uses the same bid id, so hers has to wait.
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query('INSERT INTO bids (bid_id, auction_id, bidder_id, amount) VALUES ($1, $2, $3, 1)', [bidId, await auction(), ben.id]);
    const saving = placeBid({ auctionId: id, bidderId: ann.id, bidId, amount: 20000 });
    await new Promise((r) => setTimeout(r, 200));
    const suspending = call(admin, 'post', `/admin/users/${ann.id}/suspend`).then((r) => r.status);
    await new Promise((r) => setTimeout(r, 200));
    await blocker.query('ROLLBACK');
    blocker.release();
    await saving;
    expect(await suspending).toBe(200);
    expect((await pool.query(`SELECT 1 FROM bids WHERE bidder_id = $1 AND status = 'valid'`, [ann.id])).rowCount).toBe(0);
  });
});
