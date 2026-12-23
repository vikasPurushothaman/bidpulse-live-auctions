// The auction rules as pure functions: no database, no clock, no randomness.
// All money is in whole cents. All times are milliseconds.

export type IncrementTier = { from: number; step: number };

/** Turns "0:50,1000:100" (dollars) into tiers in cents. */
export function parseIncrements(text: string): IncrementTier[] {
  const tiers = text.split(',').map((part) => {
    const [from, step] = part.split(':').map((n) => Math.round(Number(n) * 100));
    if (!Number.isInteger(from) || !Number.isInteger(step) || from! < 0 || step! <= 0) {
      throw new Error(`Bad bid increment "${part}"`);
    }
    return { from: from!, step: step! };
  });
  if (tiers[0]!.from !== 0 || tiers.some((t, i) => i > 0 && t.from <= tiers[i - 1]!.from)) {
    throw new Error('Bid increments must start at 0 and go up');
  }
  return tiers;
}

export function incrementFor(price: number, tiers: IncrementTier[]): number {
  return tiers.findLast((t) => price >= t.from)!.step;
}

export type AuctionState = {
  startingPrice: number;
  currentPrice: number | null; // null until the first bid
  leaderId: string | null;
};

export function minNextBid(state: AuctionState, tiers: IncrementTier[]): number {
  return state.currentPrice === null
    ? state.startingPrice
    : state.currentPrice + incrementFor(state.currentPrice, tiers);
}

export type NewBid = { bidderId: string; amount: number; isProxy: boolean };
export type Incoming = { bidderId: string; amount: number; kind: 'manual' | 'max' };
export type Resolution = { price: number; leaderId: string; bids: NewBid[] };

/**
 * Works out what happens when a valid bid or max bid arrives.
 * `leaderMax` is the current leader's max bid, if they set one.
 * `bids` are the history rows to save, in order.
 */
export function resolveBid(
  state: AuctionState,
  leaderMax: number | null,
  incoming: Incoming,
  tiers: IncrementTier[],
): Resolution {
  const { bidderId, amount } = incoming;
  const isProxy = incoming.kind === 'max';

  // First bid: a manual bid sets the price; a max bid starts at the starting price.
  if (state.leaderId === null || state.currentPrice === null) {
    const price = isProxy ? state.startingPrice : amount;
    return { price, leaderId: bidderId, bids: [{ bidderId, amount: price, isProxy }] };
  }

  // The leader raises their own bid (for example to reach the reserve) or their secret max.
  if (state.leaderId === bidderId) {
    if (isProxy) return { price: state.currentPrice, leaderId: bidderId, bids: [] };
    return { price: amount, leaderId: bidderId, bids: [{ bidderId, amount, isProxy }] };
  }

  const leaderId = state.leaderId;
  const ceiling = Math.max(leaderMax ?? 0, state.currentPrice);

  // The leader still wins. An equal max also wins, because it was there first.
  if (amount <= ceiling) {
    const price = Math.min(ceiling, amount + incrementFor(amount, tiers));
    return {
      price,
      leaderId,
      bids: [
        { bidderId, amount, isProxy },
        { bidderId: leaderId, amount: price, isProxy: true },
      ],
    };
  }

  // The newcomer wins. First the old leader's max bid is used up, if there was any left.
  const bids: NewBid[] = [];
  if (ceiling > state.currentPrice) bids.push({ bidderId: leaderId, amount: ceiling, isProxy: true });
  const price = isProxy ? Math.min(amount, ceiling + incrementFor(ceiling, tiers)) : amount;
  bids.push({ bidderId, amount: price, isProxy });
  return { price, leaderId: bidderId, bids };
}

/**
 * Works out price and leader from scratch, using only what people chose: manual bids and max bids.
 * Automatic bids are left out because they are only a result of those choices.
 * `choices` must be in time order, oldest first.
 */
export function recompute(
  startingPrice: number,
  choices: Incoming[],
  tiers: IncrementTier[],
): { price: number | null; leaderId: string | null } {
  // Each bidder's highest choice. Map order is the order in which that amount was reached.
  const best = new Map<string, number>();
  for (const c of choices) {
    if (c.amount <= (best.get(c.bidderId) ?? 0)) continue;
    best.delete(c.bidderId);
    best.set(c.bidderId, c.amount);
  }
  // The sort is stable, so equal amounts keep time order.
  const [top, second] = [...best].sort((a, b) => b[1] - a[1]);
  if (!top) return { price: null, leaderId: null };

  const [leaderId, max] = top;
  const pushedTo = second ? Math.min(max, second[1] + incrementFor(second[1], tiers)) : startingPrice;
  // A manual bid is public, so the price can never be below the leader's own manual bid.
  const ownManual = choices.filter((c) => c.bidderId === leaderId && c.kind === 'manual').map((c) => c.amount);
  return { price: Math.max(pushedTo, ...ownManual), leaderId };
}

export type ExtensionRules = { windowMs: number; extendMs: number };

/**
 * Anti-sniping: returns the new end time, or null if the auction is not extended.
 * The only cap is maxEndAt. A limit on the number of extensions would be unsafe: ten quick bids
 * could use them all up while adding almost no time, and then a last-second bid would work.
 */
export function extendedEnd(
  auction: { endsAt: number; maxEndAt: number },
  now: number,
  rules: ExtensionRules,
): number | null {
  if (auction.endsAt - now >= rules.windowMs) return null;
  const end = Math.min(now + rules.extendMs, auction.maxEndAt);
  return end > auction.endsAt ? end : null;
}

export function reserveMet(price: number | null, reserve: number | null): boolean {
  return price !== null && price >= (reserve ?? 0);
}
