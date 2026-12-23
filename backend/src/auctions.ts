import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from './auth.js';
import { minNextBid, reserveMet } from './bidding/rules.js';
import { cancelBid, placeBid, setMaxBid, type BidResult } from './bidding/service.js';
import { config } from './config.js';
import { inTransaction, pool } from './db.js';
import { AppError } from './errors.js';

type Viewer = { id: string; role: string };

const cents = z.number().int().positive().max(100_000_000_00);
const auctionParams = z.object({ id: z.uuid() });

const SELECT_AUCTION = `
  SELECT a.*, i.title, i.description, i.category, i.condition, i.photos, i.seller_id,
         s.name AS seller_name, l.name AS leader_name,
         (SELECT count(*) FROM bids b WHERE b.auction_id = a.id AND b.status = 'valid') AS bid_count,
         (SELECT m.amount FROM max_bids m WHERE m.auction_id = a.id AND m.bidder_id = $1) AS my_max_bid
  FROM auctions a
  JOIN items i ON i.id = a.item_id
  JOIN users s ON s.id = i.seller_id
  LEFT JOIN users l ON l.id = a.leader_id`;

/** What a viewer may see. The reserve amount is only for the seller and admins. */
function toView(row: any, viewer: Viewer) {
  const open = row.status === 'scheduled' || row.status === 'live';
  const state = { startingPrice: row.starting_price, currentPrice: row.current_price, leaderId: row.leader_id };
  return {
    id: row.id,
    status: row.status,
    title: row.title,
    description: row.description,
    category: row.category,
    condition: row.condition,
    photos: row.photos,
    sellerId: row.seller_id,
    sellerName: row.seller_name,
    startAt: row.start_at,
    endsAt: row.ends_at,
    extensionCount: row.extension_count,
    startingPrice: row.starting_price,
    currentPrice: row.current_price,
    minNextBid: open ? minNextBid(state, config.BID_INCREMENTS) : null,
    leaderId: row.leader_id,
    leaderName: row.leader_name,
    winnerId: row.winner_id,
    bidCount: row.bid_count,
    hasReserve: row.reserve_price !== null,
    reserveMet: reserveMet(row.current_price, row.reserve_price),
    myMaxBid: row.my_max_bid,
    ...((viewer.role === 'admin' || viewer.id === row.seller_id) && { reservePrice: row.reserve_price }),
  };
}

async function getAuction(id: string, viewer: Viewer) {
  const { rows } = await pool.query(`${SELECT_AUCTION} WHERE a.id = $2`, [viewer.id, id]);
  if (!rows[0]) throw new AppError(404, 'auction_not_found', 'Auction not found');
  return toView(rows[0], viewer);
}

export const auctionsRouter = Router();
auctionsRouter.use(requireAuth);

const listQuery = z.object({ status: z.enum(['scheduled', 'live', 'sold', 'unsold', 'cancelled']).optional() });

auctionsRouter.get('/', async (req, res) => {
  const { status } = listQuery.parse(req.query);
  const { rows } = await pool.query(
    `${SELECT_AUCTION} WHERE ($2::text IS NULL OR a.status = $2) ORDER BY a.ends_at LIMIT 200`,
    [req.user!.id, status ?? null],
  );
  res.json({ auctions: rows.map((row) => toView(row, req.user!)) });
});

const createBody = z
  .object({
    title: z.string().trim().min(3).max(120),
    description: z.string().trim().max(5000).default(''),
    category: z.string().trim().min(1).max(60),
    condition: z.string().trim().min(1).max(60),
    startingPrice: cents,
    reservePrice: cents.nullable().default(null),
    startAt: z.iso.datetime({ offset: true }).nullable().default(null), // null means now
    durationSeconds: z.number().int().min(10).max(30 * 24 * 3600),
  })
  .refine((b) => b.reservePrice === null || b.reservePrice >= b.startingPrice, {
    path: ['reservePrice'],
    message: 'must not be below the starting price',
  });

auctionsRouter.post('/', requireRole('seller'), async (req, res) => {
  const body = createBody.parse(req.body);
  const id = await inTransaction(async (db) => {
    const user = await db.query('SELECT status FROM users WHERE id = $1', [req.user!.id]);
    if (user.rows[0]?.status !== 'active') throw new AppError(403, 'suspended', 'Your account is suspended');
    const item = await db.query(
      `INSERT INTO items (seller_id, title, description, category, condition)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [req.user!.id, body.title, body.description, body.category, body.condition],
    );
    // GREATEST: a start time in the past means "now", by the database clock.
    const auction = await db.query(
      `INSERT INTO auctions (item_id, status, start_at, ends_at, max_end_at, starting_price, reserve_price)
       SELECT $1, CASE WHEN t.start_at <= now() THEN 'live' ELSE 'scheduled' END,
              t.start_at, t.start_at + make_interval(secs => $3::int),
              t.start_at + make_interval(secs => $3::int + $4::int), $5, $6
       FROM (SELECT GREATEST(COALESCE($2::timestamptz, now()), now()) AS start_at) t
       RETURNING id`,
      [item.rows[0].id, body.startAt, body.durationSeconds, config.SNIPE_MAX_EXTRA_SECONDS, body.startingPrice, body.reservePrice],
    );
    return auction.rows[0].id as string;
  });
  res.status(201).json({ auction: await getAuction(id, req.user!) });
});

auctionsRouter.get('/:id', async (req, res) => {
  const { id } = auctionParams.parse(req.params);
  res.json({ auction: await getAuction(id, req.user!) });
});

auctionsRouter.get('/:id/bids', async (req, res) => {
  const { id } = auctionParams.parse(req.params);
  await getAuction(id, req.user!);
  // Newest first. The row id is the order in which the server accepted the bids.
  const { rows } = await pool.query(
    `SELECT b.id, b.bid_id AS "bidId", b.bidder_id AS "bidderId", u.name AS "bidderName",
            b.amount, b.is_proxy AS "isProxy", b.status, b.created_at AS "createdAt"
     FROM bids b JOIN users u ON u.id = b.bidder_id
     WHERE b.auction_id = $1 AND (b.status = 'valid' OR $2) ORDER BY b.id DESC LIMIT 200`,
    [id, req.user!.role === 'admin'],
  );
  res.json({ bids: rows });
});

const bidReply = async (result: BidResult, viewer: Viewer) => ({
  duplicate: result.duplicate,
  leading: result.leaderId === viewer.id,
  extended: result.extended,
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
