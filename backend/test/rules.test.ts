import { describe, expect, it } from 'vitest';
import {
  extendedEnd, incrementFor, minNextBid, parseIncrements, recompute, reserveMet, resolveBid,
  type AuctionState, type Incoming,
} from '../src/bidding/rules.js';

const tiers = parseIncrements('0:50,1000:100,5000:250,20000:500');
const $ = (dollars: number) => dollars * 100;
const state = (price: number | null, leaderId: string | null = price === null ? null : 'ann'): AuctionState => ({
  startingPrice: $(100),
  currentPrice: price === null ? null : $(price),
  leaderId,
});
const manual = (bidderId: string, amount: number): Incoming => ({ bidderId, amount: $(amount), kind: 'manual' });
const max = (bidderId: string, amount: number): Incoming => ({ bidderId, amount: $(amount), kind: 'max' });
const row = (bidderId: string, amount: number, isProxy: boolean) => ({ bidderId, amount: $(amount), isProxy });

describe('bid increments', () => {
  it.each([[0, 50], [999.99, 50], [1000, 100], [4999.99, 100], [5000, 250], [19999.99, 250], [20000, 500], [900000, 500]])(
    'at $%d the step is $%d',
    (price, step) => expect(incrementFor($(price), tiers)).toBe($(step)),
  );
  it.each(['', '100:50', '0:50,1000', '0:50,1000:0', '0:50,2000:100,1000:200'])('rejects the bad table "%s"', (text) =>
    expect(() => parseIncrements(text)).toThrow(),
  );
  it('starts at the starting price, then adds a step', () => {
    expect(minNextBid(state(null), tiers)).toBe($(100));
    expect(minNextBid(state(950), tiers)).toBe($(1000));
    expect(minNextBid(state(1000), tiers)).toBe($(1100));
  });
});

describe('bids and max bids', () => {
  it('first manual bid sets the price', () => {
    expect(resolveBid(state(null), null, manual('ann', 150), tiers)).toEqual({
      price: $(150), leaderId: 'ann', bids: [row('ann', 150, false)],
    });
  });
  it('first max bid starts at the starting price', () => {
    expect(resolveBid(state(null), null, max('ann', 500), tiers)).toMatchObject({ price: $(100), leaderId: 'ann' });
  });
  it('two max bids: the higher one wins at one step above the other', () => {
    expect(resolveBid(state(300), $(500), max('ben', 800), tiers)).toEqual({
      price: $(550), leaderId: 'ben', bids: [row('ann', 500, true), row('ben', 550, true)],
    });
  });
  it('never goes above the winning max', () => {
    expect(resolveBid(state(300), $(500), max('ben', 520), tiers)).toMatchObject({ price: $(520), leaderId: 'ben' });
  });
  it('equal max bids: the earlier one wins', () => {
    expect(resolveBid(state(300), $(500), max('ben', 500), tiers)).toMatchObject({ price: $(500), leaderId: 'ann' });
  });
  it('a max bid answers a lower manual bid', () => {
    expect(resolveBid(state(300), $(500), manual('ben', 400), tiers)).toEqual({
      price: $(450), leaderId: 'ann', bids: [row('ben', 400, false), row('ann', 450, true)],
    });
  });
  it('a manual bid above the max wins at its own amount', () => {
    expect(resolveBid(state(300), $(500), manual('ben', 700), tiers)).toEqual({
      price: $(700), leaderId: 'ben', bids: [row('ann', 500, true), row('ben', 700, false)],
    });
  });
  it('raising your own max does not change the price', () => {
    expect(resolveBid(state(300), $(500), max('ann', 900), tiers)).toEqual({ price: $(300), leaderId: 'ann', bids: [] });
  });
  it('uses the step of the price range it lands in', () => {
    expect(resolveBid(state(900), $(1000), max('ben', 2000), tiers)).toMatchObject({ price: $(1100) });
  });
});

describe('recompute', () => {
  it('handles no bids at all', () => expect(recompute($(100), [], tiers)).toEqual({ price: null, leaderId: null }));

  // Two separate ways to get the answer must agree: bid by bid, and all at once from the choices.
  it('matches the bid-by-bid result for 5,000 random auctions', () => {
    let seed = 42;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    let accepted = 0;
    for (let game = 0; game < 5000; game++) {
      let now = state(null);
      const maxes = new Map<string, number>();
      const choices: Incoming[] = [];
      for (let turn = 0; turn < 12; turn++) {
        const bidderId = ['ann', 'ben', 'cat', 'dan'][random(4)]!;
        const kind = random(2) ? 'max' : 'manual';
        const least = kind === 'max' && now.leaderId === bidderId ? now.currentPrice! : minNextBid(now, tiers);
        // Small steps on purpose, so equal amounts happen often.
        const amount = least + random(8) * $(25);
        if (kind === 'max' && amount <= (maxes.get(bidderId) ?? 0)) continue;

        const result = resolveBid(now, maxes.get(now.leaderId ?? '') ?? null, { bidderId, amount, kind }, tiers);
        if (kind === 'max') {
          maxes.set(bidderId, amount);
          // The database keeps only the latest max per bidder, so the test does too.
          const old = choices.findIndex((c) => c.kind === 'max' && c.bidderId === bidderId);
          if (old >= 0) choices.splice(old, 1);
        }
        choices.push({ bidderId, amount, kind });

        expect(result.price).toBeGreaterThanOrEqual(now.currentPrice ?? 0);
        if (result.bids.length) expect(result.bids.at(-1)!.amount).toBe(result.price);
        now = { ...now, currentPrice: result.price, leaderId: result.leaderId };
        expect(recompute(now.startingPrice, choices, tiers)).toEqual({ price: result.price, leaderId: result.leaderId });
        accepted++;
      }
    }
    expect(accepted).toBeGreaterThan(20_000);
  });
});

describe('anti-sniping', () => {
  const rules = { windowMs: 30_000, extendMs: 30_000 };
  const auction = { endsAt: 100_000, maxEndAt: 400_000 };
  it.each([
    ['exactly 30s left: no', 70_000, auction, null],
    ['just under 30s left: yes', 70_001, auction, 100_001],
    ['1s left: yes', 99_000, auction, 129_000],
    ['stops at the latest end time', 99_000, { ...auction, maxEndAt: 110_000 }, 110_000],
    ['already at the latest end time', 99_000, { ...auction, maxEndAt: 100_000 }, null],
  ])('%s', (_name, now, a, expected) => expect(extendedEnd(a, now, rules)).toBe(expected));
});

it('reserve: met at or above it, and never without a bid', () => {
  expect(reserveMet($(99), $(100))).toBe(false);
  expect(reserveMet($(100), $(100))).toBe(true);
  expect(reserveMet($(1), null)).toBe(true);
  expect(reserveMet(null, null)).toBe(false);
});
