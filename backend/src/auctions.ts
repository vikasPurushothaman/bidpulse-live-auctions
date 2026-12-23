import { Router } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { recentLines } from './auctioneer/auctioneer.js';
import { getAuction, getBids, SELECT_AUCTION, toView, type Viewer } from './auction-view.js';
import { requireAuth, requireRole } from './auth.js';
import { cancelBid, placeBid, setMaxBid, type BidResult } from './bidding/service.js';
import { config } from './config.js';
import { inTransaction, pool } from './db.js';
import { AppError } from './errors.js';
import { photoList } from './listing/photos.js';

const cents = z.number().int().positive().max(100_000_000_00);
const auctionParams = z.object({ id: z.uuid() });

export const auctionsRouter = Router();
auctionsRouter.use(requireAuth);

const listQuery = z.object({
  status: z.enum(['scheduled', 'live', 'sold', 'unsold', 'cancelled']).optional(),
  mine: z.enum(['selling', 'bidding']).optional(),
});

auctionsRouter.get('/', async (req, res) => {
  const { status, mine } = listQuery.parse(req.query);
  // Open auctions first (ending soonest), then finished ones (newest).
  const { rows } = await pool.query(
    `SELECT v.*, m.amount AS my_max_bid
     FROM (${SELECT_AUCTION}) v
     LEFT JOIN max_bids m ON m.auction_id = v.id AND m.bidder_id = $1
     WHERE ($2::text IS NULL OR v.status = $2)
       AND ($3::text IS DISTINCT FROM 'selling' OR v.seller_id = $1)
       AND ($3::text IS DISTINCT FROM 'bidding' OR m.id IS NOT NULL
            OR EXISTS (SELECT 1 FROM bids b WHERE b.auction_id = v.id AND b.bidder_id = $1 AND b.status = 'valid'))
     ORDER BY v.status NOT IN ('live', 'scheduled'),
              CASE WHEN v.status IN ('live', 'scheduled') THEN v.ends_at END,
              v.ends_at DESC
     LIMIT 200`,
    [req.user!.id, status ?? null, mine ?? null],
  );
  res.json({ auctions: rows.map((row) => toView(row, req.user!)) });
});

const auctionBody = z
  .object({
    title: z.string().trim().min(3).max(120),
    description: z.string().trim().max(5000).default(''),
    category: z.string().trim().min(1).max(60),
    condition: z.string().trim().min(1).max(60),
    photos: photoList.default([]),
    startingPrice: cents,
    reservePrice: cents.nullable().default(null),
    startAt: z.iso.datetime({ offset: true }).nullable().default(null), // null means now
    durationSeconds: z.number().int().min(10).max(30 * 24 * 3600),
  })
  .refine((b) => b.reservePrice === null || b.reservePrice >= b.startingPrice, {
    path: ['reservePrice'],
    message: 'must not be below the starting price',
  });

type AuctionInput = z.infer<typeof auctionBody>;

// Works out the times by the database clock. A start time in the past means "now".
const SCHEDULE = `
  SELECT t.start_at, t.start_at + make_interval(secs => $2::int) AS ends_at,
         t.start_at + make_interval(secs => $2::int + $3::int) AS max_end_at,
         CASE WHEN t.start_at <= now() THEN 'live' ELSE 'scheduled' END AS status
  FROM (SELECT GREATEST(COALESCE($1::timestamptz, now()), now()) AS start_at) t`;
const scheduleParams = (b: AuctionInput) => [b.startAt, b.durationSeconds, config.SNIPE_MAX_EXTRA_SECONDS];

async function requireActive(db: PoolClient, userId: string): Promise<void> {
  const { rows } = await db.query('SELECT status FROM users WHERE id = $1', [userId]);
  if (rows[0]?.status !== 'active') throw new AppError(403, 'suspended', 'Your account is suspended');
}

auctionsRouter.post('/', requireRole('seller'), async (req, res) => {
  const body = auctionBody.parse(req.body);
  const id = await inTransaction(async (db) => {
    await requireActive(db, req.user!.id);
    const item = await db.query(
      `INSERT INTO items (seller_id, title, description, category, condition, photos)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [req.user!.id, body.title, body.description, body.category, body.condition, JSON.stringify(body.photos)],
    );
    const auction = await db.query(
      `INSERT INTO auctions (start_at, ends_at, max_end_at, status, item_id, starting_price, reserve_price)
       SELECT s.start_at, s.ends_at, s.max_end_at, s.status, $4, $5, $6 FROM (${SCHEDULE}) s RETURNING id`,
      [...scheduleParams(body), item.rows[0].id, body.startingPrice, body.reservePrice],
    );
    return auction.rows[0].id as string;
  });
  res.status(201).json({ auction: await getAuction(id, req.user!) });
});

/** Sellers can change everything until the auction starts, and nothing after that. */
auctionsRouter.put('/:id', requireRole('seller'), async (req, res) => {
  const { id } = auctionParams.parse(req.params);
  const body = auctionBody.parse(req.body);
  await inTransaction(async (db) => {
    await requireActive(db, req.user!.id);
    const { rows } = await db.query(
      `SELECT a.item_id, a.status = 'scheduled' AND a.start_at > now() AS editable
       FROM auctions a JOIN items i ON i.id = a.item_id
       WHERE a.id = $1 AND i.seller_id = $2 FOR UPDATE OF a`,
      [id, req.user!.id],
    );
    if (!rows[0]) throw new AppError(404, 'auction_not_found', 'Auction not found');
    if (!rows[0].editable) throw new AppError(409, 'already_started', 'You can only edit an auction before it starts');
    await db.query('UPDATE items SET title = $2, description = $3, category = $4, condition = $5, photos = $6 WHERE id = $1', [
      rows[0].item_id, body.title, body.description, body.category, body.condition, JSON.stringify(body.photos),
    ]);
    await db.query(
      `UPDATE auctions a
       SET start_at = s.start_at, ends_at = s.ends_at, max_end_at = s.max_end_at, status = s.status,
           starting_price = $5, reserve_price = $6, version = version + 1
       FROM (${SCHEDULE}) s WHERE a.id = $4`,
      [...scheduleParams(body), id, body.startingPrice, body.reservePrice],
    );
  });
  res.json({ auction: await getAuction(id, req.user!) });
});

auctionsRouter.get('/:id', async (req, res) => {
  const { id } = auctionParams.parse(req.params);
  // Auction first, bids second: the bids are then never older than the version we report.
  const auction = await getAuction(id, req.user!);
  res.json({ auction, bids: await getBids(id, false) });
});

auctionsRouter.get('/:id/bids', async (req, res) => {
  const { id } = auctionParams.parse(req.params);
  await getAuction(id, req.user!);
  res.json({ bids: await getBids(id, req.user!.role === 'admin') });
});

/** The latest auctioneer lines, newest first, for a screen that joins later. */
auctionsRouter.get('/:id/auctioneer', async (req, res) => {
  const { id } = auctionParams.parse(req.params);
  res.json({ lines: await recentLines(id).catch(() => []) }); // no Redis, no lines: the auction still works
});

const bidReply = async (result: BidResult, viewer: Viewer) => ({
  duplicate: result.duplicate,
  leading: result.leaderId === viewer.id,
  extended: result.change?.extended ?? false,
  auction: await getAuction(result.auctionId, viewer),
});

auctionsRouter.post('/:id/bids', requireRole('bidder'), async (req, res) => {
  const { id } = auctionParams.parse(req.params);
  const body = z.object({ bidId: z.uuid(), amount: cents }).parse(req.body);
  const result = await placeBid({ auctionId: id, bidderId: req.user!.id, bidId: body.bidId.toLowerCase(), amount: body.amount });
  res.status(result.duplicate ? 200 : 201).json(await bidReply(result, req.user!));
});

auctionsRouter.put('/:id/max-bid', requireRole('bidder'), async (req, res) => {
  const { id } = auctionParams.parse(req.params);
  const { amount } = z.object({ amount: cents }).parse(req.body);
  const result = await setMaxBid({ auctionId: id, bidderId: req.user!.id, amount });
  res.json(await bidReply(result, req.user!));
});

auctionsRouter.post('/:id/bids/:bidRowId/cancel', requireRole('admin'), async (req, res) => {
  const { id, bidRowId } = z.object({ id: z.uuid(), bidRowId: z.coerce.number().int().positive() }).parse(req.params);
  const { rows } = await pool.query('SELECT 1 FROM bids WHERE id = $1 AND auction_id = $2', [bidRowId, id]);
  if (!rows[0]) throw new AppError(404, 'bid_not_found', 'Bid not found');
  const result = await cancelBid(bidRowId);
  res.json({ duplicate: result.duplicate, auction: await getAuction(id, req.user!) });
});
