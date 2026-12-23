// The fraud rules as pure functions: facts in, points and plain reasons out. No database, no AI.

/** What we know about one bidder in one auction. Money is in cents. */
export type BidderFacts = {
  sellerName: string;
  accountAgeDays: number; // at their first bid in this auction
  joined: number; // auctions they ever bid in
  joinedWithSeller: number; // of those, sold by this seller
  ended: number; // finished auctions they bid in
  led: number; // of those, how many they won or were leading at the end
  reserveAuctions: number; // auctions by this seller with a secret reserve, where they did not end as leader
  stoppedAtReserve: number; // of those, how often their last bid was close to that reserve
  priceShare: number; // 0 to 1: their part of the total price rise in this auction
  manualBids: number;
  smallestRaises: number; // manual bids that raised the price by the smallest allowed step
  answeredBids: number; // bids that someone's secret max bid beat at once
  bestBid: number;
  othersMax: number | null; // the highest secret max bid of anyone else
  sharedWithSeller: 'device' | 'network' | null;
  sharedWithBidders: { names: string[]; kind: 'device' | 'network' } | null; // other bidders in this auction
};

export type Signal = { code: string; points: number; text: string };

/** At this score or above, an admin gets an alert. No single clue is enough. */
export const ALERT_SCORE = 50;

const percent = (part: number, whole: number) => Math.round((part / whole) * 100);

export function findSignals(f: BidderFacts): Signal[] {
  const found: Signal[] = [];
  const add = (code: string, points: number, text: string) => found.push({ code, points, text });

  if (f.sharedWithSeller === 'device') add('same_device_as_seller', 45, `Has used the same browser as the seller, ${f.sellerName}.`);
  if (f.sharedWithSeller === 'network') add('same_network_as_seller', 25, `Has used the same network as the seller, ${f.sellerName}.`);
  if (f.joined >= 3 && f.joinedWithSeller / f.joined >= 0.75) {
    add('one_seller', f.joinedWithSeller >= 4 ? 30 : 25, `Bids mostly on one seller: ${f.joinedWithSeller} of ${f.joined} auctions are by ${f.sellerName}.`);
  }
  if (f.ended >= 3 && f.led / f.ended <= 0.1 && f.priceShare >= 0.1) {
    add('pushes_never_wins', 20, `Pushes prices up but rarely wins: won ${f.led} of ${f.ended} finished auctions, and caused ${percent(f.priceShare, 1)}% of the price rise in this one.`);
  }
  if (f.stoppedAtReserve >= 2 && f.stoppedAtReserve / f.reserveAuctions >= 0.5) {
    add('stops_at_reserve', 25, `Stopped bidding close to the seller's secret reserve price in ${f.stoppedAtReserve} of ${f.reserveAuctions} auctions.`);
  }
  if (f.othersMax !== null && f.answeredBids >= 3 && f.bestBid <= f.othersMax && f.bestBid >= f.othersMax * 0.85) {
    add('just_under_max', 15, `Pushed another bidder's secret max bid ${f.answeredBids} times and stopped at ${percent(f.bestBid, f.othersMax)}% of it.`);
  }
  if (f.sharedWithBidders) {
    const { names, kind } = f.sharedWithBidders;
    const who = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
    add('linked_bidders', kind === 'device' ? 15 : 10, `Has used the same ${kind === 'device' ? 'browser' : 'network'} as other bidders in this auction: ${who}.`);
  }
  if (f.accountAgeDays < 7) add('new_account', 10, 'The account was less than 7 days old at the first bid.');
  if (f.manualBids >= 5 && f.smallestRaises / f.manualBids >= 0.8) {
    add('tiny_raises', 10, `Made many of the smallest possible raises: ${f.smallestRaises} of ${f.manualBids} bids.`);
  }
  return found.sort((a, b) => b.points - a.points);
}

export const totalScore = (signals: Signal[]) => Math.min(100, signals.reduce((sum, s) => sum + s.points, 0));
export const explain = (signals: Signal[]) => signals.map((s) => s.text).join(' ');
