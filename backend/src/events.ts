import type { LiveAuction, PublicBid } from './auction-view.js';
import { logger } from './logger.js';

/** Something that really happened: it is only published after the database has saved it. */
export type AuctionChange = {
  type: 'bid' | 'cancel' | 'opened' | 'closed';
  auction: LiveAuction;
  newBids: PublicBid[];
  cancelledBidIds: number[];
  extended: boolean;
};

type Listener = (change: AuctionChange) => void;
const listeners = new Set<Listener>();

export function onAuctionChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publish(change: AuctionChange): void {
  for (const listener of listeners) {
    try {
      listener(change);
    } catch (err) {
      // The bid is already saved, so a failed announcement must not turn into a failed bid.
      logger.error({ err }, 'auction change listener failed');
    }
  }
}
