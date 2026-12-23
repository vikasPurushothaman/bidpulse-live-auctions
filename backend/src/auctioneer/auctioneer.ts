import { randomUUID } from 'node:crypto';
import type { AiProvider } from '../ai/provider.js';
import { SELECT_AUCTION } from '../auction-view.js';
import { pool } from '../db.js';
import type { AuctionChange } from '../events.js';
import { logger } from '../logger.js';
import { redis } from '../redis.js';
import { readyLine, type Facts, type LineKind } from './lines.js';
import { aiMayDescribe, writeLine } from './write.js';

export type AuctioneerMessage = {
  id: string;
  auctionId: string;
  kind: LineKind;
  text: string;
  source: 'ai' | 'ready';
  at: number;
};

type Options = {
  ai: AiProvider | null;
  announce: (message: AuctioneerMessage) => void;
  /** A room hears about bids at most once in this time. */
  gapMs: number;
  aiTimeoutMs: number;
  /** For all rooms and both servers together, to stay inside free limits. */
  aiPerMinute: number;
};

const ONCE_MS = 15_000;
const TWICE_MS = 7_000;
const KEEP_LINES = 20;
const KEEP_SECONDS = 24 * 3600;
const key = (auctionId: string, name: string) => `auctioneer:${auctionId}:${name}`;

type Counts = { version: number; extensions: number; cancelled: number };
type State = Counts & { status: string; endsAt: number; facts: Omit<Facts, 'kind'> };

/** What the database says right now. The auctioneer never uses anything else. */
async function readState(auctionId: string): Promise<State | null> {
  const { rows } = await pool.query(
    `SELECT v.*, ARRAY(SELECT DISTINCT u.name FROM bids b JOIN users u ON u.id = b.bidder_id
                       WHERE b.auction_id = v.id AND b.bidder_id IS DISTINCT FROM v.leader_id) || v.seller_name AS others,
            (SELECT count(*) FROM bids b WHERE b.auction_id = v.id AND b.status = 'cancelled') AS cancelled
     FROM (${SELECT_AUCTION} WHERE a.id = $1) v`,
    [auctionId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    status: row.status,
    version: row.version,
    extensions: row.extension_count,
    cancelled: row.cancelled,
    endsAt: row.ends_at.getTime(),
    facts: { item: row.title, price: row.current_price ?? row.starting_price, leader: row.leader_name, others: row.others },
  };
}

/**
 * What is new, compared with the last time this room heard something. It only looks at saved data,
 * so it does not matter which server speaks, or how many changes happened in between.
 */
function newsIn(state: State, before: Counts): LineKind {
  if (state.cancelled > before.cancelled) return 'cancelled';
  if (state.facts.leader === null) return 'opened';
  return state.extensions > before.extensions ? 'extended' : 'bid';
}

export async function recentLines(auctionId: string): Promise<AuctioneerMessage[]> {
  return (await redis.lRange(key(auctionId, 'lines'), 0, KEEP_LINES - 1)).map((line) => JSON.parse(line));
}

/**
 * Speaks about saved changes only. It runs on both servers, and short locks in Redis decide who speaks:
 * - bids: one lock per room, which also limits how often it speaks
 * - going once, going twice and the result: one lock per moment, so each is said exactly once
 */
export function createAuctioneer({ ai, announce, gapMs, aiTimeoutMs, aiPerMinute }: Options) {
  const waiting = new Map<string, NodeJS.Timeout>();
  const running = new Set<Promise<void>>();
  let stopped = false;

  /** Runs in the background. A problem here must never reach the bidding code. */
  function run(task: () => Promise<void>): void {
    const job = task()
      .catch((err) => logger.warn({ err }, 'auctioneer could not speak'))
      .finally(() => running.delete(job));
    running.add(job);
  }

  const claim = async (name: string, ms: number) =>
    (await redis.set(name, '1', { condition: 'NX', expiration: { type: 'PX', value: ms } })) !== null;

  async function aiAllowed(): Promise<boolean> {
    if (!ai || (await redis.exists('auctioneer:ai:pause'))) return false;
    const counter = `auctioneer:ai:${Math.floor(Date.now() / 60_000)}`;
    const used = await redis.incr(counter);
    if (used === 1) await redis.expire(counter, 120);
    return used <= aiPerMinute;
  }

  async function tryAi(facts: Facts): Promise<string | null> {
    if (!ai || !aiMayDescribe(facts) || !(await aiAllowed())) return null;
    try {
      return await writeLine(ai, facts, aiTimeoutMs);
    } catch (err) {
      // The service itself is in trouble (busy, or over the free limit). Leave it alone for a while.
      if (/HTTP \d/.test((err as Error).message)) await redis.set('auctioneer:ai:pause', '1', { expiration: { type: 'EX', value: 30 } });
      return null;
    }
  }

  async function say(auctionId: string, kind: LineKind, state: State, before: Counts = state): Promise<void> {
    let source: AuctioneerMessage['source'] = 'ai';
    let text = await tryAi({ ...state.facts, kind });

    // The AI needs a moment. If something changed meanwhile, its line is old news.
    const now = await readState(auctionId);
    if (!now) return;
    if (now.version !== state.version) {
      if (now.status !== state.status) return; // it ended: the result gets its own line
      const counting = kind === 'going_once' || kind === 'going_twice';
      if (counting && now.endsAt !== state.endsAt) return; // more time: the count starts again
      text = null;
      if (!counting) kind = newsIn(now, before);
      state = now;
    }
    if (text === null) {
      source = 'ready';
      text = readyLine({ ...state.facts, kind }, state.version);
    }

    const message: AuctioneerMessage = { id: randomUUID(), auctionId, kind, text, source, at: Date.now() };
    announce(message);
    await redis
      .multi()
      .lPush(key(auctionId, 'lines'), JSON.stringify(message))
      .lTrim(key(auctionId, 'lines'), 0, KEEP_LINES - 1)
      .expire(key(auctionId, 'lines'), KEEP_SECONDS)
      .set(key(auctionId, 'said'), `${state.version}:${state.extensions}:${state.cancelled}`, { expiration: { type: 'EX', value: KEEP_SECONDS } })
      .exec();
  }

  /** Speaks about the newest state of a room, now or as soon as the room is free. */
  async function speakAbout(auctionId: string): Promise<void> {
    const turn = key(auctionId, 'turn');
    // Longer than the AI may take, so the other server cannot start while this one is still writing.
    if (!(await claim(turn, Math.max(gapMs, aiTimeoutMs + 500)))) {
      return speakLater(auctionId, Math.max(50, await redis.pTTL(turn)) + Math.random() * 100);
    }
    const [state, said] = await Promise.all([readState(auctionId), redis.get(key(auctionId, 'said'))]);
    const [version = -1, extensions = 0, cancelled = 0] = said?.split(':').map(Number) ?? [];
    if (!state || state.status !== 'live' || state.version <= version) {
      await redis.del(turn); // nothing new to say, perhaps the other server just said it
      return;
    }
    const before = { version, extensions, cancelled };
    await say(auctionId, newsIn(state, before), state, before);
  }

  function speakLater(auctionId: string, delay: number): void {
    if (stopped) return;
    if (waiting.has(auctionId)) return; // it reads the newest state when it is its turn
    waiting.set(
      auctionId,
      setTimeout(() => {
        waiting.delete(auctionId);
        run(() => speakAbout(auctionId));
      }, delay),
    );
  }

  /** Called after the database has saved a change. Returns at once, so nobody waits for the auctioneer. */
  function onChange({ type, auction }: AuctionChange): void {
    if (stopped) return;
    if (type !== 'closed') return speakLater(auction.id, 0);
    clearTimeout(waiting.get(auction.id));
    waiting.delete(auction.id);
    run(async () => {
      if (!(await claim(key(auction.id, 'result'), KEEP_SECONDS * 1000))) return;
      const state = await readState(auction.id);
      if (state) await say(auction.id, state.status === 'sold' ? 'sold' : 'unsold', state);
    });
  }

  /** "Going once" and "going twice". The end time is part of the lock, so a late bid starts the count again. */
  async function checkEndings(): Promise<void> {
    const { rows } = await pool.query(
      `SELECT id, ends_at, extract(epoch FROM ends_at - clock_timestamp()) * 1000 AS "msLeft" FROM auctions
       WHERE status = 'live' AND ends_at > clock_timestamp()
         AND ends_at <= clock_timestamp() + make_interval(secs => $1)`,
      [ONCE_MS / 1000],
    );
    for (const { id, ends_at, msLeft } of rows) {
      const kind = Number(msLeft) <= TWICE_MS ? 'going_twice' : 'going_once';
      run(async () => {
        if (!(await claim(key(id, `${kind}:${ends_at.getTime()}`), 10 * 60_000))) return;
        const state = await readState(id);
        if (state?.status === 'live' && state.endsAt === ends_at.getTime()) await say(id, kind, state);
      });
    }
  }

  const timer = setInterval(() => run(checkEndings), 1000);

  async function stop(): Promise<void> {
    stopped = true;
    clearInterval(timer);
    waiting.forEach((t) => clearTimeout(t));
    waiting.clear();
    await Promise.allSettled(running);
  }

  return { onChange, checkEndings, stop, idle: () => Promise.allSettled(running) };
}
