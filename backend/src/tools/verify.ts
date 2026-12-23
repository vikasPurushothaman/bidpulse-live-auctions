// Decides PASS or FAIL for a finished load test, by comparing what the bidders were told with what was saved.
import { replay, type Choice } from './replay.js';

export type Evidence = {
  steps: string;
  servers: string[];
  auction: {
    status: string;
    startingPrice: number;
    currentPrice: number | null;
    leaderId: string | null;
    winnerId: string | null;
    endsAt: number;
  };
  /** What the bidders sent, and the answer they got. */
  sent: { bidId: string; bidderId: string; amount: number; answer: string; instance: string; sentTwice: boolean; ms: number }[];
  /** Every bid row in the database, in the order of its id. `at` is milliseconds. */
  saved: { bidId: string; bidderId: string; amount: number; isProxy: boolean; at: number }[];
  /** Manual bids and max bids from the database, oldest first. */
  choices: Choice[];
  /** What each live screen was told at the end. */
  screens: { status: string; price: number | null; winnerId: string | null }[][];
};

export type Check = { name: string; pass: boolean; detail: string };

export function verify(e: Evidence): Check[] {
  const manual = e.saved.filter((b) => !b.isProxy);
  const savedById = new Map(manual.map((b) => [b.bidId, b]));
  const sentById = new Map(e.sent.map((b) => [b.bidId, b]));
  const accepted = e.sent.filter((b) => b.answer === 'accepted');
  const unanswered = e.sent.filter((b) => b.answer === 'no_answer');

  const lost = accepted.filter((b) => {
    const row = savedById.get(b.bidId);
    return !row || row.amount !== b.amount || row.bidderId !== b.bidderId;
  });
  // Saved, but we never sent it, or the bidder was told "no".
  const surprise = manual.filter((b) => !['accepted', 'no_answer'].includes(sentById.get(b.bidId)?.answer ?? 'never sent'));
  const doubled = manual.length - savedById.size;
  const late = e.saved.filter((b) => b.at >= e.auction.endsAt);

  const { auction } = e;
  const expected = replay(auction.startingPrice, e.steps, e.choices);
  const highestSaved = e.saved.reduce((max, b) => Math.max(max, b.amount), 0);

  const wrongScreens = e.screens.filter(
    (s) =>
      s.length !== 1 ||
      s[0]!.status !== auction.status ||
      s[0]!.price !== auction.currentPrice ||
      s[0]!.winnerId !== auction.winnerId,
  );
  const perServer = e.servers.map((name) => e.sent.filter((b) => b.instance === name).length);

  const check = (name: string, pass: boolean, detail: string): Check => ({ name, pass, detail });
  return [
    check('No lost bids', accepted.length > 0 && lost.length === 0, `${accepted.length} accepted, ${accepted.length - lost.length} found in the database`),
    check('No bids from nowhere', surprise.length === 0, `${surprise.length} saved bids that were refused or never sent`),
    check('No bid counted twice', doubled === 0, `${doubled} repeated bid ids`),
    check('Every bid got an answer', unanswered.length === 0, `${unanswered.length} without an answer`),
    check('No bid accepted after the end', late.length === 0, `${late.length} late bids saved`),
    check('Every accepted bid was high enough', expected.problems.length === 0, expected.problems[0] ?? `${e.choices.length} bids and max bids replayed`),
    check(
      'Exactly one winner, and the right one',
      auction.status === 'sold' && auction.winnerId !== null && auction.winnerId === expected.leaderId && auction.winnerId === auction.leaderId,
      auction.winnerId === expected.leaderId ? 'same winner as the separate replay' : 'the replay gives another winner',
    ),
    check(
      'Correct final price',
      auction.currentPrice !== null && auction.currentPrice === expected.price && auction.currentPrice === highestSaved,
      `saved ${auction.currentPrice}, replay ${expected.price} (cents)`,
    ),
    check('Every screen saw the same result, once', e.screens.length > 0 && wrongScreens.length === 0, `${e.screens.length - wrongScreens.length} of ${e.screens.length} screens`),
    check(
      'Both servers did real work',
      perServer.length > 1 && perServer.every((n) => n >= e.sent.length * 0.25),
      e.servers.map((name, i) => `${name}: ${perServer[i]}`).join(', '),
    ),
  ];
}
