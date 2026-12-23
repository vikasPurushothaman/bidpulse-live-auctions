import { incrementFor } from '../bidding/rules.js';
import { config } from '../config.js';
import { pool } from '../db.js';
import type { BidderFacts } from './signals.js';

type BidRow = { bidder_id: string; amount: number; is_proxy: boolean };
type Behaviour = Pick<BidderFacts, 'priceShare' | 'manualBids' | 'smallestRaises' | 'answeredBids' | 'bestBid'>;

/** Reads the bids of one auction in order and describes what each bidder did. */
export function readBehaviour(startingPrice: number, bids: BidRow[]): Map<string, Behaviour> {
  const people = new Map<string, Behaviour & { raised: number }>();
  let price: number | null = null;
  bids.forEach((bid, i) => {
    let p = people.get(bid.bidder_id);
    if (!p) people.set(bid.bidder_id, (p = { raised: 0, priceShare: 0, manualBids: 0, smallestRaises: 0, answeredBids: 0, bestBid: 0 }));
    p.bestBid = Math.max(p.bestBid, bid.amount);
    if (!bid.is_proxy) {
      const next = bids[i + 1];
      const answered = next?.is_proxy === true && next.bidder_id !== bid.bidder_id && next.amount >= bid.amount;
      p.manualBids++;
      if (price !== null && bid.amount - price === incrementFor(price, config.BID_INCREMENTS)) p.smallestRaises++;
      if (answered) p.answeredBids++;
      // An automatic answer only happened because of this bid, so that part of the rise counts too.
      p.raised += Math.max(0, (answered ? next.amount : bid.amount) - (price ?? startingPrice));
    }
    price = Math.max(price ?? 0, bid.amount);
  });
  const rise = (price ?? startingPrice) - startingPrice;
  for (const p of people.values()) p.priceShare = rise > 0 ? p.raised / rise : 0;
  return people;
}

/** Collects the facts about every bidder of one auction. */
export async function loadFacts(auctionId: string): Promise<Map<string, BidderFacts>> {
  const facts = new Map<string, BidderFacts>();
  const auction = await pool.query(
    `SELECT a.starting_price, i.seller_id, s.name AS seller_name
     FROM auctions a JOIN items i ON i.id = a.item_id JOIN users s ON s.id = i.seller_id WHERE a.id = $1`,
    [auctionId],
  );
  if (!auction.rows[0]) return facts;
  const { starting_price, seller_id, seller_name } = auction.rows[0];

  const bids = await pool.query<BidRow>(
    `SELECT bidder_id, amount, is_proxy FROM bids WHERE auction_id = $1 AND status = 'valid' ORDER BY id`,
    [auctionId],
  );
  const behaviour = readBehaviour(starting_price, bids.rows);
  const ids = [...behaviour.keys()];
  if (!ids.length) return facts;

  const [people, history, maxBids, shared] = await Promise.all([
    pool.query(
      `SELECT u.id, u.name, EXTRACT(EPOCH FROM (SELECT min(b.created_at) FROM bids b WHERE b.bidder_id = u.id AND b.auction_id = $2)
                                              - u.created_at)::float8 / 86400 AS age
       FROM users u WHERE u.id = ANY($1)`,
      [ids, auctionId],
    ),
    pool.query(
      `SELECT h.bidder_id AS id, count(*)::int AS joined,
              count(*) FILTER (WHERE i.seller_id = $2)::int AS with_seller,
              count(*) FILTER (WHERE a.status IN ('sold', 'unsold'))::int AS ended,
              count(*) FILTER (WHERE a.status IN ('sold', 'unsold') AND a.leader_id = h.bidder_id)::int AS led,
              count(*) FILTER (WHERE i.seller_id = $2 AND a.reserve_price IS NOT NULL AND a.leader_id <> h.bidder_id)::int AS reserve_auctions,
              count(*) FILTER (WHERE i.seller_id = $2 AND a.leader_id <> h.bidder_id
                                 AND h.best BETWEEN a.reserve_price * 0.88 AND a.reserve_price * 1.08)::int AS stopped
       FROM (SELECT bidder_id, auction_id, max(amount) AS best FROM bids
             WHERE bidder_id = ANY($1) AND status = 'valid' GROUP BY bidder_id, auction_id) h
       JOIN auctions a ON a.id = h.auction_id JOIN items i ON i.id = a.item_id
       GROUP BY h.bidder_id`,
      [ids, seller_id],
    ),
    pool.query('SELECT bidder_id, amount FROM max_bids WHERE auction_id = $1 ORDER BY amount DESC', [auctionId]),
    pool.query(
      `SELECT DISTINCT mine.user_id, theirs.user_id AS other_id, u.name AS other_name, mine.kind
       FROM user_devices mine
       JOIN user_devices theirs ON theirs.kind = mine.kind AND theirs.hash = mine.hash AND theirs.user_id <> mine.user_id
       JOIN users u ON u.id = theirs.user_id
       WHERE mine.user_id = ANY($1) AND (theirs.user_id = $2 OR theirs.user_id = ANY($1))
       ORDER BY u.name`,
      [ids, seller_id],
    ),
  ]);

  const historyOf = new Map(history.rows.map((h) => [h.id, h]));
  for (const { id, age } of people.rows) {
    const h = historyOf.get(id);
    if (!h) continue; // their bids were cancelled a moment ago
    const links = shared.rows.filter((s) => s.user_id === id);
    const strongest = (rows: typeof links) =>
      rows.some((s) => s.kind === 'device') ? ('device' as const) : rows.length ? ('network' as const) : null;
    const bidderLinks = links.filter((s) => s.other_id !== seller_id);
    const kind = strongest(bidderLinks);
    facts.set(id, {
      ...behaviour.get(id)!,
      sellerName: seller_name,
      accountAgeDays: age,
      joined: h.joined,
      joinedWithSeller: h.with_seller,
      ended: h.ended,
      led: h.led,
      reserveAuctions: h.reserve_auctions,
      stoppedAtReserve: h.stopped,
      othersMax: maxBids.rows.find((m) => m.bidder_id !== id)?.amount ?? null,
      sharedWithSeller: strongest(links.filter((s) => s.other_id === seller_id)),
      sharedWithBidders: kind && { kind, names: bidderLinks.filter((s) => s.kind === kind).map((s) => s.other_name) },
    });
  }
  return facts;
}
