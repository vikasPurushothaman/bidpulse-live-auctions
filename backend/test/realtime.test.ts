import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signToken } from '../src/auth.js';
import { closeDueAuctions } from '../src/bidding/closer.js';
import { cancelBid, placeBid, setMaxBid } from '../src/bidding/service.js';
import { startClock } from '../src/clock.js';
import { pool } from '../src/db.js';
import { onAuctionChange } from '../src/events.js';
import { createRealtime } from '../src/realtime.js';
import { redis } from '../src/redis.js';

// Two real servers joined only by Redis. All bids are handled by server A; Ben listens on server B.
type Running = { url: string; realtime: Awaited<ReturnType<typeof createRealtime>> };
let a: Running, b: Running;
let ann: string, ben: string;
let stopClock: () => void;
const sockets: Socket[] = [];

async function startServer(): Promise<Running> {
  const server = createServer();
  const realtime = await createRealtime(server);
  await new Promise<void>((done) => server.listen(0, done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, realtime };
}

async function connect(url: string, userId: string): Promise<Socket> {
  const socket = io(url, { transports: ['websocket'], auth: { token: signToken({ id: userId, role: 'bidder' }) }, forceNew: true });
  sockets.push(socket);
  await new Promise<void>((done, fail) => socket.once('connect', done).once('connect_error', fail));
  return socket;
}

/** Joins a room and records every message in order. */
async function watch(url: string, userId: string, auctionId: string) {
  const socket = await connect(url, userId);
  const seen: [name: string, data: any][] = [];
  socket.onAny((name, data) => name !== 'hello' && seen.push([name, data]));
  expect(await socket.emitWithAck('auction:join', auctionId)).toBe(true);
  const waitFor = async (name: string) => {
    for (let i = 0; i < 100; i++) {
      const found = seen.find(([n]) => n === name);
      if (found) return found[1];
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`"${name}" never arrived. Seen: ${seen.map(([n]) => n)}`);
  };
  return { seen, waitFor };
}

async function newAuction(seconds = 600): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO auctions (item_id, status, start_at, ends_at, max_end_at, starting_price, reserve_price)
     SELECT id, 'live', now() - interval '1 minute', now() + make_interval(secs => $1), now() + interval '1 hour', 10000, 77700
     FROM items LIMIT 1 RETURNING id`,
    [seconds],
  );
  return rows[0].id;
}
const bid = (auctionId: string, bidderId: string, amount: number) => placeBid({ auctionId, bidderId, amount, bidId: randomUUID() });

beforeAll(async () => {
  await redis.connect();
  stopClock = await startClock();
  [a, b] = await Promise.all([startServer(), startServer()]);
  onAuctionChange(a.realtime.broadcast);
  const { rows } = await pool.query(`SELECT id FROM users WHERE email IN ('bidder@demo.com', 'bidder2@demo.com') ORDER BY email`);
  [ann, ben] = rows.map((r) => r.id);
});
afterAll(async () => {
  sockets.forEach((s) => s.disconnect());
  stopClock();
  await Promise.all([a.realtime.close(), b.realtime.close()]);
  await Promise.all([pool.end(), redis.close()]);
});

describe('live updates across two servers', () => {
  it('a bid on server A reaches watchers on both servers', async () => {
    const id = await newAuction();
    const [onA, onB] = await Promise.all([watch(a.url, ann, id), watch(b.url, ben, id)]);
    await bid(id, ann, 10000);
    for (const watcher of [onA, onB]) {
      expect(await watcher.waitFor('price:update')).toMatchObject({ id, version: 1, currentPrice: 10000, leaderId: ann, bidCount: 1 });
      const accepted = await watcher.waitFor('bid:accepted');
      expect(accepted.bids).toMatchObject([{ bidderId: ann, amount: 10000, isProxy: false }]);
    }
  });

  it('announces a bid only after it is saved, and never a rejected one', async () => {
    const id = await newAuction();
    const stop = onAuctionChange((change) => {
      if (change.auction.id !== id) return;
      // A second connection can only see saved data.
      check = pool.query('SELECT count(*) AS n FROM bids WHERE auction_id = $1', [id]).then((r) => r.rows[0].n);
    });
    let check: Promise<number> | undefined;
    const watcher = await watch(b.url, ben, id);
    await bid(id, ann, 10000);
    stop();
    expect(await check).toBe(1);
    await expect(bid(id, ben, 10001)).rejects.toThrow();
    await bid(id, ben, 15000);
    await new Promise((r) => setTimeout(r, 200));
    const amounts = watcher.seen.filter(([n]) => n === 'bid:accepted').flatMap(([, d]) => d.bids.map((x: any) => x.amount));
    expect(amounts).toEqual([10000, 15000]);
  });

  it('never sends a max bid or the reserve amount', async () => {
    const id = await newAuction();
    const watcher = await watch(b.url, ben, id);
    await setMaxBid({ auctionId: id, bidderId: ann, amount: 43210 });
    await watcher.waitFor('price:update');
    const before = watcher.seen.length;
    // Raising it is secret too: watchers must not even get a message.
    await setMaxBid({ auctionId: id, bidderId: ann, amount: 54321 });
    await new Promise((r) => setTimeout(r, 200));
    expect(watcher.seen).toHaveLength(before);
    expect(JSON.stringify(watcher.seen)).not.toMatch(/43210|54321|77700/);
  });

  it('tells watchers about extensions, cancelled bids and the result', async () => {
    const id = await newAuction(10);
    const watcher = await watch(b.url, ben, id);
    await bid(id, ann, 10000);
    expect((await watcher.waitFor('auction:extended')).auctionId).toBe(id);

    const { bids } = await watcher.waitFor('bid:accepted');
    await cancelBid(bids[0].id);
    expect((await watcher.waitFor('bid:cancelled')).bidIds).toEqual([bids[0].id]);

    await pool.query(`UPDATE auctions SET ends_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await closeDueAuctions();
    expect(await watcher.waitFor('auction:closed')).toMatchObject({ status: 'unsold', winnerId: null });
    // Every change has its own version, so late messages can be spotted.
    const versions = watcher.seen.filter(([n]) => n === 'price:update').map(([, d]) => d.version);
    expect(versions).toEqual([1, 2, 3]);
  });

  it('gives both servers the same time', async () => {
    const [onA, onB] = await Promise.all([connect(a.url, ann), connect(b.url, ben)]);
    const [timeA, timeB, db] = await Promise.all([
      onA.emitWithAck('time:sync'),
      onB.emitWithAck('time:sync'),
      pool.query('SELECT clock_timestamp() AS now').then((r) => r.rows[0].now.getTime()),
    ]);
    expect(Math.abs(timeA - timeB)).toBeLessThan(200);
    expect(Math.abs(timeA - db)).toBeLessThan(200);
  });

  it('refuses a connection without a valid login', async () => {
    const socket = io(a.url, { transports: ['websocket'], auth: { token: 'nope' }, forceNew: true, reconnection: false });
    sockets.push(socket);
    const error = await new Promise<Error>((done) => socket.once('connect_error', done));
    expect(error.message).toBe('Please log in again');
  });
});
