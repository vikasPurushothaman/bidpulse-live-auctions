import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiError, type AiProvider } from '../src/ai/provider.js';
import { createAuctioneer, recentLines, type AuctioneerMessage } from '../src/auctioneer/auctioneer.js';
import { problemWith } from '../src/auctioneer/check.js';
import { readyLine, type Facts, type LineKind } from '../src/auctioneer/lines.js';
import { closeDueAuctions } from '../src/bidding/closer.js';
import { cancelBid, placeBid } from '../src/bidding/service.js';
import { pool } from '../src/db.js';
import { onAuctionChange } from '../src/events.js';
import { redis } from '../src/redis.js';

const facts = (more: Partial<Facts> = {}): Facts => ({
  kind: 'bid', item: 'Omega Seamaster watch (1968)', price: 130000, leader: 'Ben Bidder', others: ['Bella Bidder', 'Sam Seller'], ...more,
});

describe('line checker', () => {
  it.each<[string, Partial<Facts>?]>([
    ['Ben Bidder takes the lead at $1,300!'],
    ['Wow, $1300 from Ben! Who will beat it?'],
    ['A strong $1,300 bid for the Omega Seamaster watch (1968), Ben Bidder leads.'],
    ['Going once at $1,300 to Ben!', { kind: 'going_once' }],
    ['Going twice at $1,300, last call to beat Ben Bidder!', { kind: 'going_twice' }],
    ['Sold to Ben Bidder for $1,300! Congratulations, enjoy the Omega!', { kind: 'sold' }],
    ['More time! Ben Bidder leads at $1,300.', { kind: 'extended' }],
    ['Bot 14 leads at $99.50!', { leader: 'Bot 14', others: ['Bot 1', 'Bot 4'], price: 9950 }],
    ['Ben leads the bidding on this Canon AE-1 at $1,300.', { item: 'Canon AE-1 film camera' }],
  ])('allows: %s', (line, more) => expect(problemWith(line, facts(more))).toBeNull());

  it.each<[string, Partial<Facts>?]>([
    // wrong prices
    ['Ben Bidder takes the lead at $1,400!'],
    ['Ben Bidder takes the lead at $1,300! Next stop $2,000.'],
    ['Ben Bidder is at 1300!'],
    ['Ben Bidder bids $1,300k!'],
    ['Ben Bidder bids $1.300!'],
    ['Ben Bidder bids $13,00!'],
    ['Ben Bidder bids €1,300!'],
    ['Ben Bidder bids $1,300, almost two thousand!'],
    ['Ben Bidder bids $1,300 with 10 left!'],
    ['Ben Bidder bids $1,300 and ３ more!'],
    ['Ben Bidder bids $1,300, only a minute left!'],
    ['Ben Bidder takes the lead!'],
    ['A 1968 classic, Ben Bidder at $1,300.'],
    // wrong people
    ['Bella Bidder takes the lead at $1,300!'],
    ['Ben Bidder beats bella with $1,300!'],
    ['Charlie loses to Ben Bidder at $1,300!'],
    ['What a bid, $1,300!'],
    ['Bot 1 leads at $1,300!', { leader: 'Bot 14', others: ['Bot 1'] }],
    ['Bot leads at $1,300!', { leader: 'Bot 14', others: ['Bot 1'] }],
    // wrong claims
    ['Sold to Ben Bidder for $1,300!'],
    ['Going once at $1,300 to Ben Bidder!'],
    ['Ben Bidder wins at $1,300!'],
    ['Going once at $1,300 to Ben!', { kind: 'going_twice' }],
    ['Ben Bidder leads at $1,300.', { kind: 'going_once' }],
    ['Not sold to Ben Bidder at $1,300.', { kind: 'sold' }],
    ['Ben Bidder cancelled and leads at $1,300.'],
    ['The reserve is met, Ben Bidder at $1,300!'],
    ['Going once! Someone leads at $1,300.', { kind: 'going_once', leader: null }],
    ['Ben Bidder sold the Omega for $1,300.', { kind: 'sold' }],
    ['Ben Bidder has going once at $1,300!', { kind: 'going_once' }],
    ['Sold to Ben Bidder for $1,300, Ben Bidder!', { kind: 'sold' }],
    ['Sold to Ben Bidder for $1,300! Well done, Ben!', { kind: 'sold' }],
    // form
    ['Ben Bidder $1,300 https://evil.example'],
    ['Ben Bidder $1,300 <b>now</b>'],
    [`Ben Bidder leads at $1,300 ${'so '.repeat(60)}`],
    [''],
  ])('blocks: %s', (line, more) => expect(problemWith(line, facts(more))).not.toBeNull());

  it('ready-made lines contain the right price and name', () => {
    const kinds: LineKind[] = ['bid', 'extended', 'cancelled', 'going_once', 'going_twice', 'sold'];
    for (const kind of kinds) {
      for (let turn = 0; turn < 3; turn++) {
        const line = readyLine(facts({ kind }), turn);
        expect(line).toContain('$1,300');
        expect(line).toContain('Ben Bidder');
      }
    }
    expect(readyLine(facts({ kind: 'going_once', leader: null }))).toContain('No bids yet');
    expect(readyLine(facts({ kind: 'unsold', leader: null }))).toBe('Not sold. There were no bids.');
  });
});

describe('auctioneer on two servers', () => {
  let ann: string, ben: string;
  let stops: (() => unknown)[] = [];
  let said: (AuctioneerMessage & { server: string })[] = [];
  let current = ''; // other tests leave auctions behind that also end

  beforeAll(async () => {
    await redis.connect();
    const { rows } = await pool.query(`SELECT id, name FROM users WHERE name IN ('Bella Bidder', 'Ben Bidder')`);
    ann = rows.find((r) => r.name === 'Bella Bidder').id;
    ben = rows.find((r) => r.name === 'Ben Bidder').id;
  });
  beforeEach(async () => {
    said = [];
    const keys = await redis.keys('auctioneer:ai:*');
    if (keys.length) await redis.del(keys);
  });
  afterEach(async () => {
    for (const stop of stops) await stop();
    stops = [];
  });
  afterAll(() => Promise.all([pool.end(), redis.close()]));

  /** Both "servers" hear about every change here, which is harder than in real life. */
  function start(answer: string | Error | ((prompt: any) => string | Promise<string>) | null, options: object = {}) {
    let calls = 0;
    const ai: AiProvider | null = answer === null ? null : {
      name: 'fake', model: 'fake',
      async complete({ prompt }, signal) {
        calls++;
        if (answer instanceof Error) throw answer;
        const line = typeof answer === 'string' ? answer : await Promise.race([
          answer(JSON.parse(prompt)),
          new Promise<never>((_, fail) => signal.addEventListener('abort', () => fail(signal.reason))),
        ]);
        return JSON.stringify({ line });
      },
    };
    const servers = ['api1', 'api2'].map((server) => {
      const one = createAuctioneer({ ai, announce: (m) => void (m.auctionId === current && said.push({ ...m, server })), gapMs: 150, aiTimeoutMs: 100, aiPerMinute: 100, ...options });
      stops.push(onAuctionChange(one.onChange), one.stop);
      return one;
    });
    return { servers, calls: () => calls };
  }
  async function newAuction(seconds = 600, limit = 3600): Promise<string> {
    const { rows } = await pool.query(
      `INSERT INTO auctions (item_id, status, start_at, ends_at, max_end_at, starting_price)
       SELECT id, 'live', now() - interval '1 minute', now() + make_interval(secs => $1), now() + make_interval(secs => $2), 10000
       FROM items WHERE title LIKE 'Canon%' LIMIT 1 RETURNING id`,
      [seconds, limit],
    );
    return (current = rows[0].id);
  }
  const bid = (auctionId: string, bidderId: string, amount: number) => placeBid({ auctionId, bidderId, amount, bidId: randomUUID() });
  const quiet = (ms = 500) => new Promise((r) => setTimeout(r, ms));
  const NEXT_TURN = 900; // a room's lock lasts 600 ms here: the AI timeout plus 500 ms
  const texts = () => said.map((m) => m.text);

  it('shows a correct AI line once, and keeps it for late visitors', async () => {
    start((p) => `${p.person} takes the lead at ${p.price}!`);
    const id = await newAuction();
    await bid(id, ann, 10000);
    await quiet();
    expect(said).toMatchObject([{ kind: 'bid', source: 'ai', text: 'Bella Bidder takes the lead at $100!' }]);
    expect(await recentLines(id)).toMatchObject([{ text: 'Bella Bidder takes the lead at $100!' }]);
  });

  it.each([
    ['a wrong price', 'Bella Bidder takes the lead at $900!'],
    ['a wrong name', 'Ben Bidder takes the lead at $100!'],
    ['a false claim', 'Sold to Bella Bidder for $100!'],
    ['an answer that is too slow', () => new Promise<string>((r) => setTimeout(() => r('Bella Bidder at $100!'), 1000))],
    ['an error', new AiError('HTTP 503: busy', true)],
  ])('never shows %s: the ready-made line is used', async (_name, answer) => {
    start(answer);
    const id = await newAuction();
    await bid(id, ann, 10000);
    await quiet();
    expect(said).toHaveLength(1);
    expect(said[0]).toMatchObject({ source: 'ready' });
    expect(said[0]!.text).toMatch(/Bella Bidder/);
    expect(said[0]!.text).toMatch(/\$100(?!\d)/);
  });

  it('leaves the AI alone for a while when the service is in trouble', async () => {
    const { calls } = start(new AiError('HTTP 429: too many', true));
    const id = await newAuction();
    await bid(id, ann, 10000);
    await quiet(NEXT_TURN);
    await bid(id, ben, 15000);
    await quiet(NEXT_TURN);
    expect(texts()).toHaveLength(2);
    expect(calls()).toBe(1);
  });

  it('respects the AI limit per minute', async () => {
    const { calls } = start((p) => `${p.person} takes the lead at ${p.price}!`, { aiPerMinute: 0 });
    const id = await newAuction();
    await bid(id, ann, 10000);
    await quiet(300);
    expect(calls()).toBe(0);
    expect(said).toMatchObject([{ source: 'ready' }]);
  });

  it('does not repeat every bid in a rush, but always ends with the newest one', async () => {
    start(null);
    const id = await newAuction();
    for (let i = 0; i < 18; i++) await bid(id, i % 2 ? ben : ann, 10000 + i * 5000);
    await quiet(2 * NEXT_TURN);
    expect(said.length).toBeLessThan(10);
    expect(new Set(texts()).size).toBe(said.length);
    expect(texts().at(-1)).toContain('$950');
  });

  it('replaces an AI line that became old while it was written', async () => {
    let id = '';
    start(async (p) => {
      await bid(id, ben, 15000);
      return `${p.person} takes the lead at ${p.price}!`; // was true a moment ago
    });
    id = await newAuction();
    await bid(id, ann, 10000);
    await quiet(300);
    expect(texts()).not.toContain('Bella Bidder takes the lead at $100!');
    expect(texts()[0]).toMatch(/Ben Bidder.*\$150|\$150.*Ben Bidder/);
  });

  it('says going once and twice exactly once, and starts again after a late bid', async () => {
    const { servers } = start(null);
    const id = await newAuction(12);
    const tick = async () => {
      await Promise.all(servers.map((s) => s.checkEndings()));
      await quiet(100);
    };
    await tick();
    await tick();
    expect(said.map((m) => m.kind)).toEqual(['going_once']);
    await pool.query(`UPDATE auctions SET ends_at = now() + interval '5 seconds' WHERE id = $1`, [id]);
    await tick();
    await tick();
    expect(said.map((m) => m.kind)).toEqual(['going_once', 'going_twice']);

    await bid(id, ann, 10000); // moves the end to 30 seconds from now
    await quiet(300);
    await tick();
    expect(said.at(-1)).toMatchObject({ kind: 'extended' });
    await pool.query(`UPDATE auctions SET ends_at = now() + interval '12 seconds' WHERE id = $1`, [id]);
    await tick();
    expect(said.at(-1)).toMatchObject({ kind: 'going_once', text: 'Going once at $100 to Bella Bidder.' });
  });

  it('still says going once if a bid arrives meanwhile and no time can be added', async () => {
    let id = '';
    const { servers } = start(async (p) => {
      if (p.mustContain[0] === 'Going once') await bid(id, ben, 15000);
      return `Going once at ${p.price} to ${p.person}!`;
    });
    id = await newAuction(12, 12); // the end is already at its final limit
    await bid(id, ann, 10000);
    await quiet(NEXT_TURN);
    await Promise.all(servers.map((s) => s.checkEndings()));
    await quiet(300);
    expect(said.filter((m) => m.kind === 'going_once')).toMatchObject([{ source: 'ready', text: 'Going once at $150 to Ben Bidder.' }]);
  });

  it('announces the result once, and nothing after it', async () => {
    start(null);
    const id = await newAuction();
    await bid(id, ann, 10000);
    await pool.query(`UPDATE auctions SET ends_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await closeDueAuctions();
    await quiet();
    expect(said.filter((m) => m.kind === 'sold')).toMatchObject([{ text: 'Sold to Bella Bidder for $100!' }]);
    expect(said.at(-1)!.kind).toBe('sold');
  });

  it('announces a cancelled bid even if a bid was still waiting for its turn', async () => {
    start(null);
    const id = await newAuction();
    await bid(id, ann, 10000);
    await quiet(100); // the first line is out, and the room is still locked
    const result = await bid(id, ben, 15000);
    await cancelBid(result.change!.newBids[0]!.id);
    await quiet(NEXT_TURN);
    expect(texts()).toHaveLength(2);
    expect(texts().at(-1)).toBe('A bid was cancelled. Bella Bidder now leads at $100.');
  });

  it('announces a cancelled bid with the new leader, and never asks the AI about it', async () => {
    start((p) => `${p.person} cancelled at ${p.price}!`);
    const id = await newAuction();
    await bid(id, ann, 10000);
    const result = await bid(id, ben, 15000);
    await quiet(NEXT_TURN);
    await cancelBid(result.change!.newBids[0]!.id);
    await quiet(NEXT_TURN);
    expect(texts().at(-1)).toBe('A bid was cancelled. Bella Bidder now leads at $100.');
  });
});
