// Plays auctions with honest bidders and hidden shill bidders, and measures how well the detector finds the shills.
// The detector only sees the database, like in real life. Who is a shill is written to a separate file.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { minNextBid } from '../bidding/rules.js';
import { placeBid, setMaxBid } from '../bidding/service.js';
import { config } from '../config.js';
import { pool } from '../db.js';
import { AppError } from '../errors.js';
import { checkAuction } from '../fraud/detector.js';
import { saveDevice } from '../fraud/devices.js';
import { giveMockCards } from '../payments/cards.js';
import { ALERT_SCORE } from '../fraud/signals.js';
import { readArgs, toNumber } from './args.js';

const args = readArgs({ auctions: '30', shills: '10', honest: '40', seed: '101' });
const TRUTH_FILE = 'results/.fraud-truth.json';
const DOMAIN = '@fraud-test.local';

// The same seed always plays the same auctions.
let state = 0;
function random(): number {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const between = (min: number, max: number) => min + random() * (max - min);
const chance = (p: number) => random() < p;
const shuffle = <T>(list: T[]) => list.map((x) => [random(), x] as const).sort((a, b) => a[0] - b[0]).map(([, x]) => x);

type Player = {
  id: string;
  kind: string; // what they really are. Never shown to the detector.
  shillFor: number | null; // index of the seller they help
  likes: number | null; // honest fan of one seller
  budget: [number, number]; // what they pay, compared with the real value of the item
  joins: number; // how likely they are to join an auction
  ageDays: number;
  maxBids: number; // how likely they are to use a secret max bid
  started: boolean;
};

async function removeOldRun(): Promise<void> {
  const users = `(SELECT id FROM users WHERE email LIKE '%${DOMAIN}')`;
  const auctions = `(SELECT a.id FROM auctions a JOIN items i ON i.id = a.item_id WHERE i.seller_id IN ${users})`;
  await pool.query(`
    BEGIN;
    DELETE FROM fraud_alerts WHERE auction_id IN ${auctions};
    DELETE FROM notifications WHERE auction_id IN ${auctions} OR user_id IN ${users};
    DELETE FROM payments WHERE auction_id IN ${auctions};
    DELETE FROM max_bids WHERE auction_id IN ${auctions};
    DELETE FROM bids WHERE auction_id IN ${auctions};
    CREATE TEMP TABLE old_items ON COMMIT DROP AS SELECT id FROM items WHERE seller_id IN ${users};
    DELETE FROM auctions WHERE item_id IN (SELECT id FROM old_items);
    DELETE FROM items WHERE id IN (SELECT id FROM old_items);
    DELETE FROM user_devices WHERE user_id IN ${users};
    DELETE FROM users WHERE email LIKE '%${DOMAIN}';
    COMMIT;`);
}

async function addUser(role: 'seller' | 'bidder', name: string): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO users (email, name, role, password_hash, created_at) VALUES ($1, $2, $3, 'no-login', now() - interval '400 days') RETURNING id`,
    [`${randomUUID()}${DOMAIN}`, name, role],
  );
  await giveMockCards(pool, [rows[0].id]);
  return rows[0].id;
}
const share = async (kind: 'device' | 'network', ids: string[]) => {
  const value = randomBytes(16).toString('hex');
  for (const id of ids) await saveDevice(id, kind, value);
};

/** Honest people are not all alike: some of them look a bit like a shill, on purpose. */
function honestKind(i: number): Omit<Player, 'id' | 'started'> {
  const base = { shillFor: null, likes: null, budget: [0.6, 1.15] as [number, number], joins: 0.2, ageDays: between(20, 900), maxBids: 0.3 };
  if (i % 8 === 0) return { ...base, kind: 'fan of one seller', likes: Math.floor(random() * 100), joins: 0.6 };
  if (i % 8 === 1) return { ...base, kind: 'bargain hunter', budget: [0.45, 0.85], joins: 0.3 };
  if (i % 8 === 2) return { ...base, kind: 'new customer', ageDays: between(0, 3) };
  if (i % 8 === 3) return { ...base, kind: 'family member' }; // shares a network and sometimes a computer with the next one
  return { ...base, kind: 'normal bidder' };
}

function shillKind(i: number, seller: number): Omit<Player, 'id' | 'started'> {
  const base = { shillFor: seller, likes: null, budget: [0.55, 0.9] as [number, number], maxBids: 0 };
  if (i % 5 < 2) return { ...base, kind: 'careless shill', joins: 0.9, ageDays: between(0, 20) }; // same computer as the seller
  if (i % 5 < 4) return { ...base, kind: 'average shill', joins: 0.8, ageDays: between(3, 200) };
  return { ...base, kind: 'careful shill', joins: 0.7, ageDays: between(60, 400) }; // also bids normally elsewhere, to hide
}

const ignoreRejected = (err: unknown) => {
  if (!(err instanceof AppError)) throw err;
};

async function playAuction(index: number, total: number, seller: { id: string; index: number }, players: Player[]) {
  const value = Math.round(between(150, 2500)) * 100;
  const reserve = chance(0.65) ? Math.round((value * between(0.65, 0.85)) / 100) * 100 : null;
  const starting = Math.max(1000, Math.round((value * between(0.2, 0.4)) / 100) * 100);
  const endedHoursAgo = (total - index) * 8;
  const item = await pool.query(
    `INSERT INTO items (seller_id, title, description, category, condition) VALUES ($1, $2, 'Made by the fraud test.', 'Other', 'Good') RETURNING id`,
    [seller.id, `Fraud test item ${index + 1}`],
  );
  const { rows } = await pool.query(
    `INSERT INTO auctions (item_id, status, start_at, ends_at, max_end_at, starting_price, reserve_price)
     VALUES ($1, 'live', now(), now() + interval '1 day', now() + interval '1 day', $2, $3) RETURNING id`,
    [item.rows[0].id, starting, reserve],
  );
  const id: string = rows[0].id;

  const joined = players
    .filter((p) => {
      if (p.shillFor !== null) return p.shillFor === seller.index ? chance(p.joins) : chance(p.kind === 'careful shill' ? 0.15 : 0.03);
      if (p.likes !== null) return p.likes === seller.index ? chance(p.joins) : chance(0.05);
      return chance(p.joins);
    })
    .map((p) => {
      const working = p.shillFor === seller.index;
      // A shill knows the reserve from the seller and stops near it. Everyone else has their own limit.
      const limit = working && reserve ? reserve * between(0.9, 1.05) : value * between(...p.budget);
      return { ...p, player: p, working, limit, max: !working && chance(p.maxBids), quits: chance(0.1) };
    });
  for (const p of joined) {
    if (p.player.started) continue;
    p.player.started = true;
    await pool.query(`UPDATE users SET created_at = now() - make_interval(secs => $2) WHERE id = $1`, [p.id, (endedHoursAgo / 24 + p.ageDays) * 86400]);
  }

  // Rounds of bidding until nobody wants to go higher.
  for (let round = 0, active = true; active && round < 60; round++) {
    active = false;
    for (const p of shuffle(joined)) {
      const now = await pool.query('SELECT current_price, leader_id FROM auctions WHERE id = $1', [id]);
      const { current_price: price, leader_id: leader } = now.rows[0];
      if (leader === p.id || !chance(p.working ? 0.9 : 0.5)) continue; // shills are quick to push the price
      const next = minNextBid({ startingPrice: starting, currentPrice: price, leaderId: leader }, config.BID_INCREMENTS);
      if (next > p.limit || (p.quits && round > 3)) continue;
      active = true;
      const bidderId = p.id;
      if (p.max) {
        p.max = false;
        await setMaxBid({ auctionId: id, bidderId, amount: Math.floor(p.limit / 100) * 100 }).catch(ignoreRejected);
      } else {
        const jump = chance(p.working ? 0.2 : 0.35) ? between(1, 1.15) : 1;
        const amount = Math.max(next, Math.floor(Math.min(p.limit, next * jump) / 100) * 100);
        await placeBid({ auctionId: id, bidderId, bidId: randomUUID(), amount }).catch(ignoreRejected);
      }
    }
  }

  // End it, and move it into the past, so the history looks like a few normal weeks.
  await pool.query(
    `UPDATE auctions SET status = CASE WHEN leader_id IS NOT NULL AND current_price >= COALESCE(reserve_price, 0) THEN 'sold' ELSE 'unsold' END,
       winner_id = CASE WHEN current_price >= COALESCE(reserve_price, 0) THEN leader_id END,
       start_at = now() - make_interval(hours => $2 + 6), ends_at = now() - make_interval(hours => $2), max_end_at = now() - make_interval(hours => $2)
     WHERE id = $1`,
    [id, endedHoursAgo],
  );
  await pool.query('UPDATE bids SET created_at = created_at - make_interval(hours => $2) WHERE auction_id = $1', [id, endedHoursAgo]);
  return id;
}

async function main(): Promise<void> {
  const auctionCount = toNumber('auctions', args.auctions, 5, 500);
  const shillCount = toNumber('shills', args.shills, 1, 100);
  const honestCount = toNumber('honest', args.honest, 5, 500);
  const seed = (state = toNumber('seed', args.seed, 0, 1e9));
  await removeOldRun();

  const sellerCount = Math.max(2, Math.round(auctionCount / 6));
  const sellers: string[] = [];
  for (let i = 0; i < sellerCount; i++) sellers.push(await addUser('seller', `Test Seller ${i + 1}`));
  // Three or four shills work for each dishonest seller. The other sellers are honest.
  const dishonest = Math.min(sellerCount - 1, Math.max(1, Math.round(shillCount / 3.5)));

  const plans = shuffle([
    ...Array.from({ length: honestCount }, (_, i) => honestKind(i)),
    ...Array.from({ length: shillCount }, (_, i) => shillKind(i, i % dishonest)),
  ]);
  const players: Player[] = [];
  for (const [i, plan] of plans.entries()) {
    const likes = plan.likes === null ? null : plan.likes % sellerCount;
    players.push({ ...plan, likes, id: await addUser('bidder', `Test Bidder ${i + 1}`), started: false });
  }

  // Shared computers and networks, some of them innocent.
  for (const p of players) {
    if (p.kind === 'careless shill') await share('device', [p.id, sellers[p.shillFor!]!]);
    if (p.kind === 'average shill' && chance(0.5)) await share('network', [p.id, sellers[p.shillFor!]!]);
  }
  const family = players.filter((p) => p.kind === 'family member');
  for (let i = 0; i + 1 < family.length; i += 2) await share(chance(0.5) ? 'device' : 'network', [family[i]!.id, family[i + 1]!.id]);
  const neighbour = players.find((p) => p.kind === 'normal bidder');
  if (neighbour) await share('network', [neighbour.id, sellers[0]!]); // for example, students in one building

  await mkdir('results', { recursive: true });
  await writeFile(TRUTH_FILE, JSON.stringify(players.map(({ id, kind, shillFor }) => ({ id, kind, shill: shillFor !== null }))));

  const auctionIds: string[] = [];
  for (let i = 0; i < auctionCount; i++) {
    const seller = i % sellerCount;
    const id = await playAuction(i, auctionCount, { id: sellers[seller]!, index: seller }, players);
    auctionIds.push(id);
    await checkAuction(id); // like the live app: it knows only what has happened until now
  }

  // Only now compare with the truth.
  const truth: { id: string; kind: string; shill: boolean }[] = JSON.parse(await readFile(TRUTH_FILE, 'utf8'));
  const stats = await pool.query(
    `SELECT (SELECT count(*)::int FROM bids WHERE auction_id = ANY($1)) AS bids, (SELECT array_agg(DISTINCT bidder_id) FROM bids WHERE auction_id = ANY($1)) AS bidders`,
    [auctionIds],
  );
  // A pattern needs repetition, so also count the shills who bid on their seller's items at least 3 times.
  const repeated = await pool.query(
    `SELECT bidder_id FROM (SELECT b.bidder_id, i.seller_id, count(DISTINCT a.id) AS n FROM bids b JOIN auctions a ON a.id = b.auction_id
       JOIN items i ON i.id = a.item_id WHERE a.id = ANY($1) GROUP BY 1, 2) x GROUP BY bidder_id HAVING max(n) >= 3`,
    [auctionIds],
  );
  const often = new Set(repeated.rows.map((r) => r.bidder_id));
  const alerts = await pool.query('SELECT bidder_id, max(score) AS score, count(*)::int AS alerts FROM fraud_alerts WHERE auction_id = ANY($1) GROUP BY 1', [auctionIds]);
  const flagged = new Map(alerts.rows.map((a) => [a.bidder_id, a]));
  const played = truth.filter((t) => stats.rows[0].bidders.includes(t.id));
  const caught = played.filter((t) => t.shill && flagged.has(t.id));
  const missed = played.filter((t) => t.shill && !flagged.has(t.id));
  const falseAlarms = played.filter((t) => !t.shill && flagged.has(t.id));
  const ratio = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 1000 : null);
  const kinds = (list: typeof played) => list.map((t) => t.kind).sort();

  const report = {
    ranAt: new Date().toISOString(),
    seed,
    auctions: auctionCount,
    bids: stats.rows[0].bids,
    honestBidders: played.filter((t) => !t.shill).length,
    shillBidders: played.filter((t) => t.shill).length,
    alertScore: ALERT_SCORE,
    caught: caught.length,
    missed: missed.length,
    falseAlarms: falseAlarms.length,
    precision: ratio(caught.length, caught.length + falseAlarms.length),
    recall: ratio(caught.length, caught.length + missed.length),
    shillsWith3Auctions: { total: played.filter((t) => t.shill && often.has(t.id)).length, caught: caught.filter((t) => often.has(t.id)).length },
    missedKinds: kinds(missed),
    falseAlarmKinds: kinds(falseAlarms),
  };
  console.log(`\nFraud test, seed ${seed}: ${report.auctions} auctions, ${report.bids} bids, ${report.honestBidders} honest bidders, ${report.shillBidders} hidden shills`);
  const pct = (n: number | null) => (n === null ? 'no alerts' : `${(n * 100).toFixed(1)}%`);
  console.log(`  Caught         ${report.caught}`);
  console.log(`  Missed         ${report.missed}  ${report.missedKinds.join(', ')}`);
  console.log(`  False alarms   ${report.falseAlarms}  ${report.falseAlarmKinds.join(', ')}`);
  console.log(`  Precision      ${pct(report.precision)}  (of the people we flagged, how many were shills)`);
  console.log(`  Recall         ${pct(report.recall)}  (of all shills, how many we found)`);
  console.log(`  Shills who bid in 3 or more auctions of their seller: caught ${report.shillsWith3Auctions.caught} of ${report.shillsWith3Auctions.total}`);
  await writeFile('results/fraud.json', `${JSON.stringify(report, null, 2)}\n`);
  console.log('Saved to results/fraud.json. The alerts are on the admin screen.');
}

try {
  await main();
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
