import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { signToken, type Role } from '../src/auth.js';
import { closeDueAuctions, openDueAuctions } from '../src/bidding/closer.js';
import { parseIncrements, recompute, type Incoming } from '../src/bidding/rules.js';
import { placeBid, setMaxBid } from '../src/bidding/service.js';
import { pool } from '../src/db.js';

const app = createApp();
type Person = { id: string; role: Role };
let seller: Person, admin: Person, ann: Person, ben: Person, cat: Person;

async function person(role: Role): Promise<Person> {
  const { rows } = await pool.query(
    `INSERT INTO users (email, name, role, password_hash) VALUES ($1, $1, $2, 'x') RETURNING id, role`,
    [`${randomUUID()}@test.com`, role],
  );
  return rows[0];
}

const call = (who: Person, method: 'get' | 'post' | 'put', path: string, body?: object) => {
  const req = request(app)[method](`/api/auctions${path}`).set('Authorization', `Bearer ${signToken(who)}`);
  return body ? req.send(body) : req;
};
async function newAuction(options: object = {}): Promise<string> {
  const res = await call(seller, 'post', '', {
    title: 'Test item', category: 'Test', condition: 'Good', startingPrice: 10000, durationSeconds: 600, ...options,
  });
  expect(res.status).toBe(201);
  return res.body.auction.id;
}
const bid = (who: Person, id: string, amount: number, bidId: string = randomUUID()) =>
  call(who, 'post', `/${id}/bids`, { bidId, amount });
const maxBid = (who: Person, id: string, amount: number) => call(who, 'put', `/${id}/max-bid`, { amount });
const view = async (id: string, who = ann) => (await call(who, 'get', `/${id}`)).body.auction;
const history = async (id: string, who = ann) => (await call(who, 'get', `/${id}/bids`)).body.bids;
const endsIn = (id: string, seconds: number) =>
  pool.query(
    `UPDATE auctions SET start_at = now() - interval '1 hour', ends_at = now() + make_interval(secs => $2) WHERE id = $1`,
    [id, seconds],
  );

beforeAll(async () => {
  [seller, admin, ann, ben, cat] = await Promise.all(
    (['seller', 'admin', 'bidder', 'bidder', 'bidder'] as const).map(person),
  ) as [Person, Person, Person, Person, Person];
});
afterAll(() => pool.end());

describe('placing bids', () => {
  it('accepts a good bid and rejects a low one', async () => {
    const id = await newAuction();
    expect((await bid(ann, id, 9999)).body.error.code).toBe('bid_too_low');
    const first = await bid(ann, id, 10000);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ leading: true, auction: { currentPrice: 10000, minNextBid: 15000 } });
    expect((await bid(ben, id, 14999)).body.error).toEqual({
      code: 'bid_too_low', message: 'The lowest amount you can enter now is $150',
    });
  });

  it('runs two max bids against each other and keeps the winning max secret', async () => {
    const id = await newAuction();
    await maxBid(ann, id, 50000);
    const res = await maxBid(ben, id, 80000);
    expect(res.body).toMatchObject({ leading: true, auction: { currentPrice: 55000, myMaxBid: 80000 } });
    const seenByAnn = JSON.stringify([await view(id), await history(id)]);
    expect(seenByAnn).not.toContain('80000');
    expect((await history(id)).map((b: any) => [b.bidderId, b.amount, b.isProxy])).toEqual([
      [ben.id, 55000, true], [ann.id, 50000, true], [ann.id, 10000, true],
    ]);
  });

  it('a max bid can only go up, and sending it twice is harmless', async () => {
    const id = await newAuction();
    await maxBid(ann, id, 50000);
    expect((await maxBid(ann, id, 40000)).body.error.code).toBe('max_bid_too_low');
    expect((await maxBid(ann, id, 50000)).body.duplicate).toBe(true);
    expect(await history(id)).toHaveLength(1);
  });

  it('a retry with the same bidId counts once, even after closing', async () => {
    const id = await newAuction();
    const bidId = randomUUID();
    await bid(ann, id, 10000, bidId);
    expect((await bid(ann, id, 10000, bidId.toUpperCase())).body.duplicate).toBe(true);
    await endsIn(id, -1);
    await closeDueAuctions();
    const late = await bid(ann, id, 10000, bidId);
    expect(late.status).toBe(200);
    expect(await history(id)).toHaveLength(1);
  });

  it('a bidId cannot be reused for another amount, person or auction', async () => {
    const [id, other] = [await newAuction(), await newAuction()];
    const bidId = randomUUID();
    await bid(ann, id, 10000, bidId);
    for (const res of [await bid(ann, id, 20000, bidId), await bid(ben, id, 10000, bidId), await bid(ann, other, 10000, bidId)]) {
      expect(res.body.error.code).toBe('bid_id_reused');
    }
  });

  it('rejects bids before the start, after the end, and from the wrong people', async () => {
    const future = await newAuction({ startAt: new Date(Date.now() + 3600_000).toISOString() });
    expect((await bid(ann, future, 10000)).body.error.code).toBe('auction_not_started');

    const ended = await newAuction();
    await endsIn(ended, -1); // time is up, but the closer has not run yet
    expect((await bid(ann, ended, 10000)).body.error.code).toBe('auction_closed');
    await closeDueAuctions();
    expect((await maxBid(ann, ended, 10000)).body.error.code).toBe('auction_closed');

    const id = await newAuction();
    expect((await bid(seller, id, 10000)).status).toBe(403);
    const suspended = await person('bidder');
    await pool.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [suspended.id]);
    expect((await bid(suspended, id, 10000)).body.error.code).toBe('suspended');
    expect((await maxBid(suspended, id, 10000)).body.error.code).toBe('suspended');
    expect((await bid(ann, randomUUID(), 10000)).status).toBe(404);
    expect((await bid(ann, id, 100.5)).status).toBe(400);
    expect(await history(id)).toEqual([]);
  });
});

describe('anti-sniping', () => {
  it('a late bid extends the auction, but a quiet max raise does not', async () => {
    const id = await newAuction();
    await endsIn(id, 10);
    const before = Date.parse((await view(id)).endsAt);
    const res = await maxBid(ann, id, 50000);
    expect(res.body.extended).toBe(true);
    const gained = Date.parse(res.body.auction.endsAt) - before;
    expect(gained).toBeGreaterThan(19_000);
    expect(gained).toBeLessThan(21_000);
    expect((await maxBid(ann, id, 60000)).body.extended).toBe(false);
  });

  it('many quick bids cannot use up the protection', async () => {
    const id = await newAuction();
    await endsIn(id, 29);
    for (let i = 0; i < 12; i++) expect((await bid(i % 2 ? ann : ben, id, 10000 + i * 5000)).body.extended).toBe(true);
    await pool.query(`UPDATE auctions SET ends_at = now() + interval '1 second' WHERE id = $1`, [id]);
    expect((await bid(ann, id, 200000)).body.extended).toBe(true);
  });

  it('never goes past the latest end time', async () => {
    const id = await newAuction();
    await endsIn(id, 10);
    await pool.query('UPDATE auctions SET max_end_at = ends_at WHERE id = $1', [id]);
    const res = await bid(ann, id, 10000);
    expect(res.status).toBe(201);
    expect(res.body.extended).toBe(false);
    expect(res.body.auction.finalTime).toBe(true);
  });

  it('says it is final time only when the last extension reaches the limit', async () => {
    const id = await newAuction();
    await endsIn(id, 10);
    await pool.query(`UPDATE auctions SET max_end_at = ends_at + interval '5 seconds' WHERE id = $1`, [id]);
    expect((await view(id)).finalTime).toBe(false);
    expect((await bid(ann, id, 10000)).body).toMatchObject({ extended: true, auction: { finalTime: true } });
  });
});

describe('closing', () => {
  it('sells when the reserve is met, and hides the reserve from bidders', async () => {
    const id = await newAuction({ reservePrice: 20000 });
    await bid(ann, id, 10000);
    expect(await view(id)).toMatchObject({ hasReserve: true, reserveMet: false });
    expect(await view(id)).not.toHaveProperty('reservePrice');
    expect((await view(id, seller)).reservePrice).toBe(20000);
    await bid(ben, id, 20000);
    await endsIn(id, -1);
    await closeDueAuctions();
    expect(await view(id)).toMatchObject({ status: 'sold', winnerId: ben.id, currentPrice: 20000, reserveMet: true });
  });

  it('does not sell below the reserve or without bids', async () => {
    const [low, empty] = [await newAuction({ reservePrice: 20000 }), await newAuction()];
    await bid(ann, low, 19999);
    await Promise.all([endsIn(low, -1), endsIn(empty, -1)]);
    await closeDueAuctions();
    for (const id of [low, empty]) expect(await view(id)).toMatchObject({ status: 'unsold', winnerId: null });
  });

  it('closes each auction exactly once when several servers try together', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => newAuction()));
    await Promise.all(ids.map((id) => endsIn(id, -1)));
    const closed = (await Promise.all([1, 2, 3, 4].map(() => closeDueAuctions()))).flat().map((a) => a.id);
    expect(closed.sort()).toEqual(ids.sort());
  });

  it('opens scheduled auctions when their time comes', async () => {
    const id = await newAuction({ startAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(await openDueAuctions()).not.toContain(id);
    await endsIn(id, 60);
    expect(await openDueAuctions()).toEqual([id]);
  });
});

describe('editing and lists', () => {
  const details = { title: 'New title', category: 'Books', condition: 'Fair', startingPrice: 5000, reservePrice: 9000, durationSeconds: 120 };
  const later = () => new Date(Date.now() + 3600_000).toISOString();

  it('lets the seller change everything before the start, and nothing after it', async () => {
    const id = await newAuction({ startAt: later() });
    const res = await call(seller, 'put', `/${id}`, { ...details, startAt: later() });
    expect(res.body.auction).toMatchObject({ title: 'New title', startingPrice: 5000, reservePrice: 9000, status: 'scheduled' });
    expect(Date.parse(res.body.auction.endsAt) - Date.parse(res.body.auction.startAt)).toBe(120_000);

    const live = await newAuction();
    expect((await call(seller, 'put', `/${live}`, details)).body.error.code).toBe('already_started');
  });

  it('hides other sellers auctions from editing', async () => {
    const id = await newAuction({ startAt: later() });
    expect((await call(await person('seller'), 'put', `/${id}`, details)).status).toBe(404);
    expect((await call(ann, 'put', `/${id}`, details)).status).toBe(403);
  });

  it('lists what I sell and what I bid on', async () => {
    const [dora, other] = [await person('bidder'), await person('seller')];
    const [withBid, withMax] = [await newAuction(), await newAuction()];
    await bid(dora, withBid, 10000);
    await maxBid(dora, withMax, 30000);
    const bidding = (await call(dora, 'get', '?mine=bidding')).body.auctions;
    expect(bidding.map((a: any) => [a.id, a.myMaxBid]).sort()).toEqual([[withBid, null], [withMax, 30000]].sort());
    expect((await call(other, 'get', '?mine=selling')).body.auctions).toEqual([]);
    const selling = (await call(seller, 'get', '?mine=selling')).body.auctions;
    expect(selling.map((a: any) => a.id)).toContain(withBid);
  });
});

describe('cancelling a bid', () => {
  const cancel = (id: string, rowId: number, who = admin) => call(who, 'post', `/${id}/bids/${rowId}/cancel`);

  it('undoes the price that a fake bid pushed up', async () => {
    const id = await newAuction();
    await bid(cat, id, 30000);
    await maxBid(ben, id, 80000); // Ben leads at 350
    await bid(ann, id, 50000); // Ann pushes Ben to 550
    expect((await view(id)).currentPrice).toBe(55000);
    const fake = (await history(id)).find((b: any) => b.bidderId === ann.id);
    const res = await cancel(id, fake.id);
    expect(res.body.auction).toMatchObject({ currentPrice: 35000, leaderId: ben.id, reserveMet: true });
    expect((await history(id))[0]).toMatchObject({ bidderId: ben.id, amount: 35000 });
  });

  it('gives the lead to the next bidder, and drops the max bid of the cancelled one', async () => {
    const id = await newAuction();
    await bid(ann, id, 10000);
    await maxBid(ben, id, 80000);
    const top = (await history(id))[0];
    expect((await cancel(id, top.id)).body.auction).toMatchObject({ currentPrice: 10000, leaderId: ann.id });
    expect((await view(id, ben)).myMaxBid).toBeNull();
    expect((await cancel(id, top.id)).body.duplicate).toBe(true);
  });

  it('goes back to no bids, and bidding can start again', async () => {
    const id = await newAuction();
    await bid(ann, id, 10000);
    const [only] = await history(id);
    expect((await cancel(id, only.id)).body.auction).toMatchObject({ currentPrice: null, leaderId: null, minNextBid: 10000 });
    expect((await bid(ben, id, 10000)).status).toBe(201);
  });

  it('is for admins only, and only while live', async () => {
    const id = await newAuction();
    await bid(ann, id, 10000);
    const [only] = await history(id);
    expect((await cancel(id, only.id, ann)).status).toBe(403);
    await endsIn(id, -1);
    expect((await cancel(id, only.id)).body.error.code).toBe('auction_closed');
  });
});

describe('many bids at the same moment', () => {
  it('lets exactly one of 30 equal bids through', async () => {
    const id = await newAuction();
    const people = await Promise.all(Array.from({ length: 30 }, () => person('bidder')));
    const results = await Promise.allSettled(
      people.map((p) => placeBid({ auctionId: id, bidderId: p.id, bidId: randomUUID(), amount: 10000 })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await history(id)).toHaveLength(1);
  });

  it('counts one bid when the same request arrives 10 times together', async () => {
    const id = await newAuction();
    const same = { auctionId: id, bidderId: ann.id, bidId: randomUUID(), amount: 10000 };
    const results = await Promise.all(Array.from({ length: 10 }, () => placeBid(same)));
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(await history(id)).toHaveLength(1);
  });

  it('ends with the right price and leader after 40 max bids in any order', async () => {
    const id = await newAuction();
    const people = await Promise.all(Array.from({ length: 40 }, () => person('bidder')));
    // $600 apart, which is more than the biggest step, so the highest max can never be rejected.
    await Promise.allSettled(
      people.map((p, i) => setMaxBid({ auctionId: id, bidderId: p.id, amount: 100_000 + i * 60_000 })),
    );
    const auction = await view(id);
    expect(auction.leaderId).toBe(people[39]!.id);

    // Work out the answer again from the saved max bids only.
    const saved = await pool.query<Incoming>(
      `SELECT bidder_id AS "bidderId", amount, 'max' AS kind FROM max_bids WHERE auction_id = $1 ORDER BY updated_at`,
      [id],
    );
    const expected = recompute(10000, saved.rows, parseIncrements('0:50,1000:100,5000:250,20000:500'));
    expect({ price: auction.currentPrice, leaderId: auction.leaderId }).toEqual(expected);
    const bids = await history(id);
    expect(auction.currentPrice).toBe(Math.max(...bids.map((b: any) => b.amount)));
    expect(auction.bidCount).toBe(bids.length);
  });
});
