export type LineKind = 'opened' | 'bid' | 'extended' | 'cancelled' | 'going_once' | 'going_twice' | 'sold' | 'unsold';

/** Everything the auctioneer may talk about. It all comes from the database. */
export type Facts = {
  kind: LineKind;
  item: string;
  price: number; // cents: the current price, or the starting price if there are no bids
  leader: string | null;
  /** Other people in this auction. Never sent to the AI, only used to catch a wrong name. */
  others: string[];
};

export const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

const BID: ((name: string, price: string) => string)[] = [
  (name, price) => `New high bid: ${price} from ${name}.`,
  (name, price) => `${name} takes the lead at ${price}.`,
  (name, price) => `${price} is the price to beat, from ${name}.`,
];

/** The ready-made line. Always correct, never needs the AI. `turn` only gives some variety. */
export function readyLine({ kind, item, price, leader }: Facts, turn = 0): string {
  const amount = usd(price);
  switch (kind) {
    case 'opened':
      return `Bidding is open for ${item}. We start at ${amount}.`;
    case 'cancelled':
      return leader
        ? `A bid was cancelled. ${leader} now leads at ${amount}.`
        : `A bid was cancelled. There are no bids now, and we start again at ${amount}.`;
    case 'extended':
      return `Late bid, so there is more time! ${leader ?? 'No one'} leads at ${amount}.`;
    case 'going_once':
      return leader ? `Going once at ${amount} to ${leader}.` : `Going once! No bids yet, starting at ${amount}.`;
    case 'going_twice':
      return leader ? `Going twice at ${amount} to ${leader}. Last chance!` : `Going twice! Still no bids at ${amount}. Last chance!`;
    case 'sold':
      return `Sold to ${leader} for ${amount}!`;
    case 'unsold':
      return leader ? `Not sold. The highest bid was ${amount}, but the reserve was not met.` : 'Not sold. There were no bids.';
    case 'bid':
      return BID[turn % BID.length]!(leader ?? 'No one', amount);
  }
}
