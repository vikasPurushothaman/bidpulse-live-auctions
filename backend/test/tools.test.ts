import { describe, expect, it } from 'vitest';
import { parseIncrements, recompute } from '../src/bidding/rules.js';
import { toNumber, toRange } from '../src/tools/args.js';
import { replay, type Choice } from '../src/tools/replay.js';
import { verify, type Evidence } from '../src/tools/verify.js';

const steps = '0:50,1000:100,5000:250,20000:500';
const manual = (bidderId: string, usd: number): Choice => ({ bidderId, amount: usd * 100, kind: 'manual' });
const max = (bidderId: string, usd: number): Choice => ({ bidderId, amount: usd * 100, kind: 'max' });

describe('separate replay', () => {
  it.each<[string, Choice[], number, string]>([
    ['bids that go up', [manual('ann', 100), manual('ben', 150), manual('ann', 1000)], 1000, 'ann'],
    ['two max bids', [max('ann', 500), max('ben', 800)], 550, 'ben'],
    ['equal max bids: the first wins', [max('ann', 500), max('ben', 500)], 500, 'ann'],
    ['a max bid answers a bid', [max('ann', 500), manual('ben', 300)], 350, 'ann'],
    ['the bigger step from $1,000', [max('ann', 3000), manual('ben', 1000)], 1100, 'ann'],
  ])('%s', (_name, choices, price, leaderId) => {
    expect(replay(10000, steps, choices)).toEqual({ price: price * 100, leaderId, problems: [] });
  });

  it('notices a bid that was too low', () => {
    expect(replay(10000, steps, [manual('ann', 100), manual('ben', 120)]).problems).toHaveLength(1);
  });

  it('agrees with the real rules on 2,000 random auctions', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let game = 0; game < 2000; game++) {
      const choices: Choice[] = [];
      for (let i = 0; i < 10; i++) {
        const now = replay(10000, steps, choices);
        const bidderId = 'abcd'[random(4)]!;
        if (choices.some((c) => c.kind === 'max' && c.bidderId === bidderId)) continue;
        const amount = (now.price ?? 5000) + 50000 + random(6) * 10000;
        choices.push({ bidderId, amount, kind: random(3) ? 'manual' : 'max' });
      }
      const { price, leaderId } = replay(10000, steps, choices);
      expect({ price, leaderId }).toEqual(recompute(10000, choices, parseIncrements(steps)));
    }
  });
});

describe('load test checks', () => {
  // A small, correct run: Ann bids 100, Ben 150, and a third bid is refused.
  const good = (): Evidence => ({
    steps,
    servers: ['api1', 'api2'],
    auction: { status: 'sold', startingPrice: 10000, currentPrice: 15000, leaderId: 'ben', winnerId: 'ben', endsAt: 1000 },
    sent: [
      { bidId: '1', bidderId: 'ann', amount: 10000, answer: 'accepted', instance: 'api1', sentTwice: false, ms: 1 },
      { bidId: '2', bidderId: 'ben', amount: 15000, answer: 'accepted', instance: 'api2', sentTwice: false, ms: 1 },
      { bidId: '3', bidderId: 'ann', amount: 15000, answer: 'bid_too_low', instance: 'api1', sentTwice: false, ms: 1 },
    ],
    saved: [
      { bidId: '1', bidderId: 'ann', amount: 10000, isProxy: false, at: 100 },
      { bidId: '2', bidderId: 'ben', amount: 15000, isProxy: false, at: 200 },
    ],
    choices: [manual('ann', 100), manual('ben', 150)],
    screens: [[{ status: 'sold', price: 15000, winnerId: 'ben' }], [{ status: 'sold', price: 15000, winnerId: 'ben' }]],
  });
  const failed = (change: (e: Evidence) => void) => {
    const e = good();
    change(e);
    return verify(e).filter((c) => !c.pass).map((c) => c.name);
  };

  it('passes a correct run', () => expect(failed(() => {})).toEqual([]));

  it.each<[string, (e: Evidence) => void]>([
    ['No lost bids', (e) => void e.saved.shift()],
    ['No lost bids', (e) => void (e.saved[0]!.amount = 9000)],
    ['No bids from nowhere', (e) => void (e.sent[0]!.answer = 'bid_too_low')],
    ['No bid counted twice', (e) => void e.saved.push(e.saved[1]!)],
    ['Every bid got an answer', (e) => void (e.sent[2]!.answer = 'no_answer')],
    ['No bid accepted after the end', (e) => void (e.saved[1]!.at = 1000)],
    ['Every accepted bid was high enough', (e) => void (e.choices[1]!.amount = 12000)],
    ['Exactly one winner, and the right one', (e) => void (e.auction.winnerId = 'ann')],
    ['Exactly one winner, and the right one', (e) => void (e.auction.status = 'unsold')],
    ['Correct final price', (e) => void (e.auction.currentPrice = 20000)],
    ['Every screen saw the same result, once', (e) => void (e.screens[1]![0]!.price = 10000)],
    ['Every screen saw the same result, once', (e) => void e.screens[0]!.push(e.screens[0]![0]!)],
    ['Every screen saw the same result, once', (e) => void (e.screens[0] = [])],
    ['Both servers did real work', (e) => e.sent.forEach((b) => (b.instance = 'api1'))],
  ])('catches a problem: %s', (name, breakIt) => expect(failed(breakIt)).toContain(name));
});

it('explains bad options', () => {
  expect(toRange('max', '500-2000')).toEqual({ min: 500, max: 2000 });
  expect(toRange('max', '500')).toEqual({ min: 500, max: 500 });
  for (const bad of ['a-b', '9-1', '']) expect(() => toRange('max', bad)).toThrow('--max');
  expect(() => toNumber('bots', '0', 1, 10)).toThrow('--bots');
});
