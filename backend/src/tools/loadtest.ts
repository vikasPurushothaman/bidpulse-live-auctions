// Many bidders on one auction, through nginx, on both servers. Then it checks its own results.
import { mkdir, writeFile } from 'node:fs/promises';
import { signToken } from '../auth.js';
import { startClock, serverNow } from '../clock.js';
import { pool } from '../db.js';
import { pick, readArgs, sleep, toNumber, toRange } from './args.js';
import { Bidder, botAccounts, callApi, countBy, joinAll, usd } from './bidder.js';
import { verify, type Evidence } from './verify.js';

const args = readArgs({
  bidders: '200',
  duration: '60', // seconds until the planned end
  overtime: '15', // seconds that late bids may add in total (the app's own limit is 5 minutes)
  interval: '500-2500', // thinking time between bids, in milliseconds
  proxy: '10', // % of bidders that also set a max bid
});

function percentile(sorted: number[], p: number): number {
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? 0);
}

async function createAuction(duration: number, overtime: number): Promise<string> {
  const seller = await pool.query(`SELECT id FROM users WHERE role = 'seller' AND status = 'active' AND email NOT LIKE '%@fraud-test.local' ORDER BY created_at, email LIMIT 1`);
  const { data, status } = await callApi(signToken({ id: seller.rows[0].id, role: 'seller' }), 'POST', '/auctions', {
    title: `Load test ${new Date().toISOString().slice(0, 19)}`,
    category: 'Other',
    condition: 'Good',
    startingPrice: 100_00,
    durationSeconds: duration,
  });
  if (status !== 201) throw new Error(`Could not create the auction: ${JSON.stringify(data)}`);
  // With bids this frequent, every run would last the full 5 extra minutes. So this one auction gets a shorter limit.
  await pool.query('UPDATE auctions SET max_end_at = ends_at + make_interval(secs => $2) WHERE id = $1', [data.auction.id, overtime]);
  return data.auction.id;
}

async function collect(auctionId: string, bidders: Bidder[]): Promise<Evidence> {
  const { rows: [a] } = await pool.query('SELECT * FROM auctions WHERE id = $1', [auctionId]);
  const saved = await pool.query(
    `SELECT bid_id AS "bidId", bidder_id AS "bidderId", amount, is_proxy AS "isProxy", created_at AS at
     FROM bids WHERE auction_id = $1 ORDER BY id`,
    [auctionId],
  );
  // Each bidder sets a max bid at most once here, so created_at is the moment it was set.
  const choices = await pool.query(
    `SELECT "bidderId", amount, kind FROM (
       SELECT bidder_id AS "bidderId", amount, 'manual' AS kind, created_at AS at FROM bids WHERE auction_id = $1 AND NOT is_proxy
       UNION ALL SELECT bidder_id, amount, 'max', created_at FROM max_bids WHERE auction_id = $1
     ) c ORDER BY at`,
    [auctionId],
  );
  return {
    steps: process.env.BID_INCREMENTS ?? '0:50,1000:100,5000:250,20000:500',
    servers: ['api1', 'api2'],
    auction: {
      status: a.status,
      startingPrice: a.starting_price,
      currentPrice: a.current_price,
      leaderId: a.leader_id,
      winnerId: a.winner_id,
      endsAt: a.ends_at.getTime(),
    },
    sent: bidders.flatMap((b) => b.sent),
    saved: saved.rows.map((r) => ({ ...r, at: r.at.getTime() })),
    choices: choices.rows,
    screens: bidders.map((b) => b.results),
  };
}

async function main(): Promise<boolean> {
  const count = toNumber('bidders', args.bidders, 2, 1000);
  const duration = toNumber('duration', args.duration, 20, 3600);
  const overtime = toNumber('overtime', args.overtime, 0, 300);
  const interval = toRange('interval', args.interval);
  const proxy = toNumber('proxy', args.proxy, 0, 100);

  const accounts = await botAccounts(count);
  const auctionId = await createAuction(duration, overtime);
  const bidders = accounts.map(({ id, name }) => new Bidder(id, name, auctionId));
  await joinAll(bidders);
  const connections = countBy(bidders.map((b) => b.liveInstance));
  console.log(`${count} bidders are live on one auction. Connections: ${JSON.stringify(connections)}`);

  const endsAt = () => Date.parse(String(bidders[0]!.auction!.endsAt));
  const started = serverNow();
  let maxBidsSet = 0;

  async function run(bidder: Bidder, index: number): Promise<void> {
    await sleep(pick({ min: 0, max: interval.max }));
    // Max bids arrive all through the auction, each one well above the price at that moment.
    let maxBidAt = ((index + 0.5) / count) * 100 < proxy ? started + pick({ min: 0, max: duration * 800 }) : Infinity;
    while (serverNow() < endsAt() - 1500) {
      if (serverNow() >= maxBidAt) {
        maxBidAt = Infinity;
        if (await bidder.setMax(bidder.auction!.minNextBid! + Math.round(pick({ min: 1000, max: 20_000 })) * 100)) maxBidsSet++;
      }
      if (!bidder.leading) {
        // Some people jump ahead. One bid in 20 is sent twice at once, like a double click or a network retry.
        const jump = Math.random() < 0.05 ? 100_00 : 0;
        await bidder.bid(bidder.auction!.minNextBid! + jump, Math.random() < 0.05);
      }
      await sleep(Math.min(pick(interval), Math.max(50, endsAt() - 1500 - serverNow())));
    }
    // The last-second rush: everyone bids once more, from 1 second before the end to 0.3 seconds after it.
    // A bid here can still move the end, so wait for the final one.
    const finalEnd = endsAt();
    await sleep(finalEnd - serverNow() + pick({ min: -1000, max: 300 }));
    const a = bidder.auction!;
    await bidder.bid(a.minNextBid ?? a.currentPrice! + 500_00);
  }

  const progress = setInterval(() => {
    const a = bidders[0]!.auction!;
    const sent = bidders.reduce((n, b) => n + b.sent.length, 0);
    console.log(`${Math.round((endsAt() - serverNow()) / 1000)}s left  ${usd(a.currentPrice)}  ${sent} sent  ${a.bidCount} saved`);
  }, 5000);
  await Promise.all(bidders.map(run));
  const seconds = (Math.min(serverNow(), endsAt()) - started) / 1000;
  clearInterval(progress);

  // The closer runs once a second. Give the result time to reach every screen.
  for (let i = 0; i < 50 && bidders.some((b) => b.results.length === 0); i++) await sleep(200);
  await sleep(1500); // long enough to notice a second "closed" message

  const evidence = await collect(auctionId, bidders);
  const checks = verify(evidence);
  const pass = checks.every((c) => c.pass);

  const { sent, saved } = evidence;
  const times = sent.map((b) => b.ms).sort((a, b) => a - b);
  const report = {
    pass,
    ranAt: new Date().toISOString(),
    bidders: count,
    seconds: Math.round(seconds),
    connections,
    bidsSent: sent.length,
    bidsPerSecond: Math.round(sent.length / seconds),
    sentTwice: sent.filter((b) => b.sentTwice).length,
    answers: countBy(sent.map((b) => b.answer)),
    handledBy: countBy(sent.map((b) => b.instance)),
    maxBidsSet,
    savedManualBids: saved.filter((b) => !b.isProxy).length,
    savedAutomaticBids: saved.filter((b) => b.isProxy).length,
    finalPrice: usd(evidence.auction.currentPrice),
    answerTimeMs: { p50: percentile(times, 50), p95: percentile(times, 95), p99: percentile(times, 99), max: percentile(times, 100) },
    checks,
  };

  console.log('\nResults');
  for (const key of ['bidsSent', 'bidsPerSecond', 'sentTwice', 'answers', 'handledBy', 'maxBidsSet', 'savedManualBids', 'savedAutomaticBids', 'finalPrice', 'answerTimeMs'] as const) {
    console.log(`  ${key.padEnd(20)} ${typeof report[key] === 'object' ? JSON.stringify(report[key]) : report[key]}`);
  }
  console.log('\nChecks');
  for (const c of checks) console.log(`  ${c.pass ? 'PASS' : 'FAIL'}  ${c.name.padEnd(40)} ${c.detail}`);
  console.log(`\n${pass ? 'PASS' : 'FAIL'}: ${checks.filter((c) => c.pass).length} of ${checks.length} checks passed`);

  await mkdir('results', { recursive: true });
  await writeFile('results/loadtest.json', `${JSON.stringify(report, null, 2)}\n`);
  console.log('Saved to results/loadtest.json');
  bidders.forEach((b) => b.leave());
  return pass;
}

const stopClock = await startClock();
try {
  if (!(await main())) process.exitCode = 1;
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  stopClock();
  await pool.end();
}
