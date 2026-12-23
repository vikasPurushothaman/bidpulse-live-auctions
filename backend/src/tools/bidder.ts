import { randomUUID } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import type { LiveAuction } from '../auction-view.js';
import { signToken } from '../auth.js';
import { pool } from '../db.js';
import { giveMockCards } from '../payments/cards.js';
import { sleep } from './args.js';

export const API_URL = process.env.API_URL ?? 'http://nginx';

/** What we sent and what we were told. `answer` is "accepted", an error code, or "no_answer". */
export type SentBid = {
  bidId: string;
  bidderId: string;
  amount: number;
  sentTwice: boolean;
  answer: string;
  instance: string;
  ms: number;
};

/** Creates (or finds) the bot accounts. They have no usable password, so nobody can log in as a bot. */
export async function botAccounts(count: number): Promise<{ id: string; name: string }[]> {
  const { rows } = await pool.query(
    `INSERT INTO users (email, name, role, password_hash)
     SELECT 'bot' || n || '@bots.local', 'Bot ' || n, 'bidder', 'no-login' FROM generate_series(1, $1::int) n
     ON CONFLICT (email) DO UPDATE SET name = excluded.name, status = 'active' RETURNING id, name`,
    [count],
  );
  await giveMockCards(pool, rows.map((r) => r.id));
  return rows;
}

export async function callApi(token: string, method: string, path: string, body?: object) {
  const res = await fetch(`${API_URL}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const data: any = await res.json().catch(() => null);
  return { status: res.status, instance: res.headers.get('x-instance') ?? 'none', data };
}

/** One pretend person: has a live connection like a real browser, and bids over HTTP like the web app. */
export class Bidder {
  readonly token: string;
  auction: LiveAuction | null = null;
  liveInstance = '';
  readonly results: { status: string; price: number | null; winnerId: string | null }[] = [];
  readonly sent: SentBid[] = [];
  private socket: Socket | null = null;

  constructor(
    readonly id: string,
    readonly name: string,
    readonly auctionId: string,
  ) {
    this.token = signToken({ id, role: 'bidder' });
  }

  async join(): Promise<void> {
    const socket = io(API_URL, { transports: ['websocket'], auth: { token: this.token }, forceNew: true });
    this.socket = socket;
    socket.on('hello', ({ instance }) => (this.liveInstance = instance));
    socket.on('price:update', (auction: LiveAuction) => this.see(auction));
    socket.on('auction:closed', ({ status, price, winnerId }) => this.results.push({ status, price, winnerId }));
    const joinRoom = () => socket.timeout(10_000).emitWithAck('auction:join', this.auctionId);
    await new Promise<void>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${this.name} could not connect to ${API_URL}`)), 15_000);
      socket.once('connect', () => {
        clearTimeout(timer);
        done();
      });
    });
    await joinRoom();
    socket.on('connect', () => void joinRoom().catch(() => {})); // after a lost connection
    const { data } = await callApi(this.token, 'GET', `/auctions/${this.auctionId}`);
    if (!data?.auction) throw new Error(data?.error?.message ?? 'Could not load the auction');
    this.see(data.auction);
  }

  leave(): void {
    this.socket?.disconnect();
  }

  get leading(): boolean {
    return this.auction?.leaderId === this.id;
  }

  get open(): boolean {
    return this.auction?.status === 'live' || this.auction?.status === 'scheduled';
  }

  private see(auction: LiveAuction): void {
    if (!this.auction || auction.version > this.auction.version) this.auction = auction;
  }

  /** Places a bid. With no answer it tries again with the same bidId, so the bid can only count once. */
  async bid(amount: number, sendTwice = false): Promise<SentBid> {
    const bidId = randomUUID();
    const record: SentBid = {
      bidId, bidderId: this.id, amount, sentTwice: sendTwice, answer: 'no_answer', instance: 'none', ms: 0,
    };
    this.sent.push(record);
    const post = () => callApi(this.token, 'POST', `/auctions/${this.auctionId}/bids`, { bidId, amount });
    const started = performance.now();
    for (let attempt = 1; attempt <= 3 && record.answer === 'no_answer'; attempt++) {
      if (attempt > 1) await sleep(200 * attempt);
      const replies = await Promise.allSettled(sendTwice ? [post(), post()] : [post()]);
      for (const reply of replies) {
        if (reply.status === 'rejected' || reply.value.status >= 500) continue;
        const { status, instance, data } = reply.value;
        record.instance = instance;
        // If the same bid was sent twice, one "yes" is enough: the other may be the same bid seen again.
        if (status < 300) {
          record.answer = 'accepted';
          this.see(data.auction);
        } else if (record.answer !== 'accepted') {
          record.answer = data?.error?.code ?? `http_${status}`;
        }
      }
    }
    record.ms = performance.now() - started;
    return record;
  }

  async setMax(amount: number): Promise<boolean> {
    const { status, data } = await callApi(this.token, 'PUT', `/auctions/${this.auctionId}/max-bid`, { amount });
    if (status < 300) this.see(data.auction);
    return status < 300;
  }
}

/** Connects bidders in small groups, like people arriving, so they do not all knock at the same moment. */
export async function joinAll(bidders: Bidder[]): Promise<void> {
  for (let i = 0; i < bidders.length; i += 25) {
    await Promise.all(bidders.slice(i, i + 25).map((b) => b.join()));
  }
}

export function countBy(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const v of values) counts[v] = (counts[v] ?? 0) + 1;
  return counts;
}

export const usd = (cents: number | null) => (cents === null ? 'none' : `$${(cents / 100).toLocaleString('en-US')}`);
