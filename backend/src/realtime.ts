import { createAdapter } from '@socket.io/redis-adapter';
import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { z } from 'zod';
import type { AuctioneerMessage } from './auctioneer/auctioneer.js';
import { verifyToken } from './auth.js';
import { serverNow } from './clock.js';
import { config } from './config.js';
import type { AuctionChange } from './events.js';
import { logger } from './logger.js';
import { redis } from './redis.js';

const room = (auctionId: string) => `auction:${auctionId}`;
const LOBBY = 'lobby'; // screens that list many auctions

/** Live updates. The Redis adapter passes every message on to clients of the other server. */
export async function createRealtime(server: HttpServer) {
  const pub = redis.duplicate();
  const sub = redis.duplicate();
  for (const client of [pub, sub]) client.on('error', (err) => logger.error({ err }, 'redis (live updates) error'));
  await Promise.all([pub.connect(), sub.connect()]);

  // The adapter does not handle a failed publish, and that would crash the server if Redis stops.
  const publish = pub.publish.bind(pub);
  Object.assign(pub, {
    publish: (channel: string, message: Buffer) =>
      publish(channel, message).catch((err) => {
        logger.warn({ err }, 'live update not passed to the other server');
        return 0;
      }),
  });

  const io = new Server(server, {
    transports: ['websocket'], // one connection stays on one server, so no sticky sessions are needed
    adapter: createAdapter(pub, sub),
    maxHttpBufferSize: 10_000,
  });

  io.use((socket, next) => {
    try {
      verifyToken(String(socket.handshake.auth.token ?? ''));
      next();
    } catch (err) {
      next(err as Error);
    }
  });

  io.on('connection', (socket) => {
    socket.emit('hello', { instance: config.INSTANCE_NAME });

    socket.on('time:sync', (reply: unknown) => {
      if (typeof reply === 'function') reply(serverNow());
    });
    socket.on('auction:join', async (id: unknown, reply: unknown) => {
      const parsed = z.uuid().safeParse(id);
      if (parsed.success) await socket.join(room(parsed.data));
      if (typeof reply === 'function') reply(parsed.success);
    });
    socket.on('auction:leave', (id: unknown) => void socket.leave(room(String(id))));
    socket.on('lobby:join', async (reply: unknown) => {
      await socket.join(LOBBY);
      if (typeof reply === 'function') reply(true);
    });
    socket.on('lobby:leave', () => void socket.leave(LOBBY));
  });

  function broadcast({ type, auction, newBids, cancelledBidIds, extended }: AuctionChange): void {
    const target = io.to(room(auction.id));
    const base = { auctionId: auction.id, version: auction.version };
    if (cancelledBidIds.length) target.emit('bid:cancelled', { ...base, bidIds: cancelledBidIds });
    if (newBids.length) target.emit('bid:accepted', { ...base, bids: newBids });
    if (extended) target.emit('auction:extended', { ...base, endsAt: auction.endsAt });
    if (type === 'closed') {
      target.emit('auction:closed', {
        ...base,
        status: auction.status,
        price: auction.currentPrice,
        winnerId: auction.winnerId,
        winnerName: auction.winnerId && auction.leaderName,
      });
    }
    // The full public state. A screen that missed something is correct again after this one.
    io.to([room(auction.id), LOBBY]).emit('price:update', auction);
  }

  const announce = (message: AuctioneerMessage) => void io.to(room(message.auctionId)).emit('auctioneer:message', message);

  async function close(): Promise<void> {
    await io.close(); // also closes the HTTP server
    await Promise.allSettled([pub.close(), sub.close()]);
  }

  return { broadcast, announce, close };
}
