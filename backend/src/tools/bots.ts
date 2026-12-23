// Fills an auction with bots that bid like people. See "Bots" in the README.
import { startClock, serverNow } from '../clock.js';
import { pool } from '../db.js';
import { pick, readArgs, sleep, toNumber, toRange } from './args.js';
import { Bidder, botAccounts, countBy, joinAll, usd } from './bidder.js';

const args = readArgs({
  auction: '', // auction id; empty = the live auction that ends first
  bots: '20',
  max: '500-5000', // the most each bot will pay, in dollars
  interval: '500-3000', // thinking time between bids, in milliseconds
  snipe: '10', // % of bots that wait for the last 5 seconds
  proxy: '20', // % of bots that set one max bid instead of bidding by hand
});

async function main(): Promise<void> {
  const count = toNumber('bots', args.bots, 1, 1000);
  const max = toRange('max', args.max);
  const interval = toRange('interval', args.interval);
  const snipe = toNumber('snipe', args.snipe, 0, 100);
  const proxy = toNumber('proxy', args.proxy, 0, 100 - snipe);

  const { rows } = await pool.query(
    `SELECT a.id, i.title FROM auctions a JOIN items i ON i.id = a.item_id
     WHERE a.status = 'live' AND a.ends_at > now() AND ($1 = '' OR a.id::text = $1) ORDER BY a.ends_at LIMIT 1`,
    [args.auction],
  );
  if (!rows[0]) throw new Error(args.auction ? 'That auction is not live' : 'No auction is live right now');

  const accounts = await botAccounts(count);
  const bots = accounts.map(({ id, name }) => new Bidder(id, name, rows[0].id));
  await joinAll(bots);
  console.log(`${count} bots joined "${rows[0].title}" (${rows[0].id})`);

  const kindOf = (i: number) => {
    const share = ((i + 0.5) / count) * 100;
    return share < snipe ? 'sniper' : share < snipe + proxy ? 'max bidder' : 'bidder';
  };
  console.log(countBy(bots.map((_, i) => kindOf(i))));

  async function run(bot: Bidder, kind: string): Promise<void> {
    const limit = Math.round(pick(max)) * 100;
    if (kind === 'max bidder') {
      await sleep(pick(interval));
      if (bot.open && bot.auction!.minNextBid! <= limit) await bot.setMax(limit);
      return;
    }
    while (bot.open) {
      const left = Date.parse(String(bot.auction!.endsAt)) - serverNow();
      if (kind === 'sniper' && left > 5000) {
        await sleep(Math.min(left - 5000 + Math.random() * 4000, 1000));
        continue;
      }
      await sleep(kind === 'sniper' ? Math.random() * 1000 : pick(interval));
      if (!bot.open || bot.leading) continue;
      const next = bot.auction!.minNextBid!;
      if (next > limit) return; // too expensive now, and the price only goes up
      await bot.bid(next);
    }
  }

  const progress = setInterval(() => {
    const a = bots[0]!.auction!;
    const left = Math.max(0, Math.round((Date.parse(String(a.endsAt)) - serverNow()) / 1000));
    console.log(`${usd(a.currentPrice)}  leader ${a.leaderName ?? 'none'}  ${a.bidCount} bids  ${left}s left`);
  }, 3000);
  await Promise.all(bots.map((bot, i) => run(bot, kindOf(i))));
  while (bots[0]!.open && Date.parse(String(bots[0]!.auction!.endsAt)) - serverNow() < 40_000) await sleep(500);
  clearInterval(progress);

  const end = bots[0]!.auction!;
  console.log(`\n${end.status}: ${usd(end.currentPrice)}, ${end.leaderName ?? 'no bids'}`);
  if (bots[0]!.open) console.log('Every bot has reached its limit. The auction is still running.');
  console.log('Answers:', countBy(bots.flatMap((b) => b.sent.map((s) => s.answer))));
  bots.forEach((b) => b.leave());
}

const stopClock = await startClock();
try {
  await main();
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  stopClock();
  await pool.end();
}
