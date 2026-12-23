import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { getSocket } from './socket';

/** The part that changes live. Must match toLive() in the backend. */
export type LiveAuction = {
  id: string;
  version: number;
  status: 'scheduled' | 'live' | 'sold' | 'unsold' | 'cancelled';
  startAt: string;
  endsAt: string;
  extensionCount: number;
  finalTime: boolean; // late bids no longer add time
  currentPrice: number | null;
  minNextBid: number | null;
  leaderId: string | null;
  leaderName: string | null;
  winnerId: string | null;
  bidCount: number;
  reserveMet: boolean;
};

export type Auction = LiveAuction & {
  title: string;
  description: string;
  category: string;
  condition: string;
  photos: string[];
  sellerId: string;
  sellerName: string;
  startingPrice: number;
  hasReserve: boolean;
  reservePrice?: number | null; // only sent to the seller and admins
  myMaxBid: number | null;
};

export type Bid = {
  id: number;
  bidderId: string;
  bidderName: string;
  amount: number;
  isProxy: boolean;
  createdAt: string;
};

export type AuctioneerLine = { id: string; auctionId: string; text: string; source: 'ai' | 'ready'; at: number };

export const money = (cents: number) =>
  (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: cents % 100 ? 2 : 0,
  });

/** "12.50" becomes 1250. Returns null if it is not a positive amount with at most two decimals. */
export function toCents(text: string): number | null {
  if (!/^\d+(\.\d{1,2})?$/.test(text.trim())) return null;
  const cents = Math.round(Number(text) * 100);
  return cents > 0 ? cents : null;
}

// Live messages can get lost (for example if Redis restarts), so every screen also reloads now and then.
const RELOAD_MS = 15_000;

/** Runs `load` now, after every reconnect and every 15 seconds, and stays in a live room meanwhile. */
function useLiveRoom(room: { join: string; leave: string; id?: string }, load: () => void, events: Record<string, (data: any) => void>) {
  const latest = useRef({ load, events });
  latest.current = { load, events };

  useEffect(() => {
    const socket = getSocket();
    const args = room.id ? [room.id] : [];
    const names = Object.keys(latest.current.events);
    const handlers = names.map((name) => (data: unknown) => latest.current.events[name]!(data));
    // Join first, then load. The other way round, a bid in between would be missed.
    const join = () => socket?.emit(room.join, ...args, () => latest.current.load());

    names.forEach((name, i) => socket?.on(name, handlers[i]!));
    socket?.on('connect', join);
    if (socket?.connected) join();
    latest.current.load();
    const timer = setInterval(() => latest.current.load(), RELOAD_MS);
    return () => {
      clearInterval(timer);
      names.forEach((name, i) => socket?.off(name, handlers[i]!));
      socket?.off('connect', join);
      socket?.emit(room.leave, ...args);
    };
  }, [room.join, room.leave, room.id]);
}

export function useAuction(id: string) {
  const [data, setData] = useState<{ auction: Auction; bids: Bid[] } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [lines, setLines] = useState<AuctioneerLine[]>([]);

  const addLines = useCallback((more: AuctioneerLine[]) => {
    setLines((old) => {
      const known = new Set(old.map((l) => l.id));
      return [...old, ...more.filter((l) => !known.has(l.id))].sort((a, b) => b.at - a.at).slice(0, 20);
    });
  }, []);

  const load = useCallback(() => {
    api<{ auction: Auction; bids: Bid[] }>(`/auctions/${id}`)
      .then((fresh) => {
        setError('');
        // A slow answer must not overwrite something newer that arrived live.
        setData((old) => (old && old.auction.version > fresh.auction.version ? old : fresh));
      })
      .catch((err: Error) => setError(err.message));
    // Only decoration: if this fails, the auction still works.
    api<{ lines: AuctioneerLine[] }>(`/auctions/${id}/auctioneer`).then((r) => addLines(r.lines)).catch(() => {});
  }, [id, addLines]);

  const version = useRef(0);
  version.current = data?.auction.version ?? 0;

  useLiveRoom({ join: 'auction:join', leave: 'auction:leave', id }, load, {
    'price:update': (live: LiveAuction) => {
      if (live.id !== id) return;
      if (live.version > version.current + 1) load(); // we missed a message
      setData((old) => (old && live.version > old.auction.version ? { ...old, auction: { ...old.auction, ...live } } : old));
    },
    'bid:accepted': (msg: { auctionId: string; bids: Bid[] }) => {
      if (msg.auctionId !== id) return;
      setData((old) => {
        if (!old) return old;
        const known = new Set(old.bids.map((b) => b.id));
        const added = msg.bids.filter((b) => !known.has(b.id));
        return { ...old, bids: [...added, ...old.bids].sort((a, b) => b.id - a.id) };
      });
    },
    'bid:cancelled': (msg: { auctionId: string; bidIds: number[] }) => {
      if (msg.auctionId !== id) return;
      setNotice('An admin cancelled a bid. The price was worked out again.');
      setData((old) => old && { ...old, bids: old.bids.filter((b) => !msg.bidIds.includes(b.id)) });
    },
    'auctioneer:message': (line: AuctioneerLine) => {
      if (line.auctionId === id) addLines([line]);
    },
    'auction:extended': (msg: { auctionId: string }) => {
      if (msg.auctionId === id) setNotice('Late bid: the auction was extended.');
    },
  });

  return { ...data, error, notice, lines, reload: load };
}

export function useAuctionList(query: string) {
  const [auctions, setAuctions] = useState<Auction[] | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api<{ auctions: Auction[] }>(`/auctions${query}`)
      .then((fresh) => {
        setError('');
        setAuctions((old) =>
          fresh.auctions.map((a) => {
            const known = old?.find((o) => o.id === a.id);
            return known && known.version > a.version ? known : a;
          }),
        );
      })
      .catch((err: Error) => setError(err.message));
  }, [query]);

  useLiveRoom({ join: 'lobby:join', leave: 'lobby:leave' }, load, {
    'price:update': (live: LiveAuction) =>
      setAuctions((old) => old && old.map((a) => (a.id === live.id && live.version > a.version ? { ...a, ...live } : a))),
  });

  return { auctions, error };
}
