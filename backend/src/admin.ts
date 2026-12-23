import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from './auth.js';
import { cancelBids } from './bidding/service.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import { logger } from './logger.js';

export const adminRouter = Router();
adminRouter.use(requireAuth, requireRole('admin'));

const SELECT_ALERTS = `
  SELECT f.id, f.score, f.signals, f.explanation, f.status, f.created_at AS "createdAt", f.reviewed_at AS "reviewedAt",
         r.name AS "reviewedBy", f.auction_id AS "auctionId", i.title AS "auctionTitle", a.status AS "auctionStatus",
         f.bidder_id AS "bidderId", b.name AS "bidderName", b.status AS "bidderStatus",
         i.seller_id AS "sellerId", s.name AS "sellerName"
  FROM fraud_alerts f
  JOIN auctions a ON a.id = f.auction_id
  JOIN items i ON i.id = a.item_id
  JOIN users b ON b.id = f.bidder_id
  JOIN users s ON s.id = i.seller_id
  LEFT JOIN users r ON r.id = f.reviewed_by`;

const alertStatus = z.enum(['open', 'confirmed', 'dismissed']);
const userParams = z.object({ id: z.uuid() });

/** Live auctions first, because there an admin can still do something. */
adminRouter.get('/alerts', async (req, res) => {
  const { status } = z.object({ status: alertStatus.default('open') }).parse(req.query);
  const { rows } = await pool.query(
    `${SELECT_ALERTS} WHERE f.status = $1 ORDER BY a.status = 'live' DESC, f.score DESC, f.created_at DESC LIMIT 200`,
    [status],
  );
  res.json({ alerts: rows });
});

adminRouter.put('/alerts/:id', async (req, res) => {
  const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
  const { status } = z.object({ status: alertStatus }).parse(req.body);
  const done = await pool.query(
    `UPDATE fraud_alerts SET status = $2, reviewed_by = CASE WHEN $2 = 'open' THEN NULL ELSE $3::uuid END,
            reviewed_at = CASE WHEN $2 = 'open' THEN NULL ELSE now() END WHERE id = $1`,
    [id, status, req.user!.id],
  );
  if (!done.rowCount) throw new AppError(404, 'alert_not_found', 'Alert not found');
  const { rows } = await pool.query(`${SELECT_ALERTS} WHERE f.id = $1`, [id]);
  res.json({ alert: rows[0] });
});

/** Everything an admin needs to judge one person. */
adminRouter.get('/users/:id', async (req, res) => {
  const { id } = userParams.parse(req.params);
  const [user, auctions, alerts, links] = await Promise.all([
    pool.query('SELECT id, name, email, role, status, created_at AS "createdAt" FROM users WHERE id = $1', [id]),
    pool.query(
      `SELECT a.id, i.title, a.status, i.seller_id AS "sellerId", s.name AS "sellerName", a.current_price AS "price",
              a.leader_id = $1 AS "leading", h.bids, h.cancelled, h.best, h.last_at AS "lastBidAt"
       FROM (SELECT auction_id, count(*) FILTER (WHERE status = 'valid')::int AS bids,
                    count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
                    max(amount) FILTER (WHERE status = 'valid') AS best, max(created_at) AS last_at
             FROM bids WHERE bidder_id = $1 GROUP BY auction_id) h
       JOIN auctions a ON a.id = h.auction_id JOIN items i ON i.id = a.item_id JOIN users s ON s.id = i.seller_id
       ORDER BY a.status = 'live' DESC, h.last_at DESC LIMIT 100`,
      [id],
    ),
    pool.query(`${SELECT_ALERTS} WHERE f.bidder_id = $1 ORDER BY f.created_at DESC LIMIT 100`, [id]),
    pool.query(
      `SELECT u.id, u.name, u.role, u.status, array_agg(DISTINCT mine.kind) AS kinds
       FROM user_devices mine
       JOIN user_devices theirs ON theirs.kind = mine.kind AND theirs.hash = mine.hash AND theirs.user_id <> mine.user_id
       JOIN users u ON u.id = theirs.user_id
       WHERE mine.user_id = $1 GROUP BY u.id ORDER BY u.name LIMIT 50`,
      [id],
    ),
  ]);
  if (!user.rows[0]) throw new AppError(404, 'user_not_found', 'User not found');
  res.json({ user: user.rows[0], auctions: auctions.rows, alerts: alerts.rows, sharedWith: links.rows });
});

adminRouter.post('/auctions/:auctionId/bidders/:id/cancel-bids', async (req, res) => {
  const { auctionId, id } = z.object({ auctionId: z.uuid(), id: z.uuid() }).parse(req.params);
  const result = await cancelBids(auctionId, id);
  logger.info({ admin: req.user!.id, bidderId: id, auctionId }, 'admin cancelled bids');
  res.json({ cancelled: result.change?.cancelledBidIds.length ?? 0 });
});

async function setStatus(id: string, status: 'active' | 'suspended') {
  const { rows } = await pool.query(
    `UPDATE users SET status = $2 WHERE id = $1 AND role <> 'admin' RETURNING id, name, status`,
    [id, status],
  );
  if (!rows[0]) throw new AppError(404, 'user_not_found', 'User not found, or this account cannot be suspended');
  return rows[0];
}

/** Suspends first, so no new bid can arrive, and then removes their bids from every live auction. */
adminRouter.post('/users/:id/suspend', async (req, res) => {
  const { id } = userParams.parse(req.params);
  const user = await setStatus(id, 'suspended');
  const { rows } = await pool.query(
    `SELECT DISTINCT a.id FROM bids b JOIN auctions a ON a.id = b.auction_id
     WHERE b.bidder_id = $1 AND b.status = 'valid' AND a.status = 'live'`,
    [id],
  );
  let auctionsCleaned = 0;
  for (const auction of rows) {
    try {
      await cancelBids(auction.id, id);
      auctionsCleaned++;
    } catch (err) {
      // It ended a moment ago: a finished sale is not changed here.
      if (!(err instanceof AppError && err.code === 'auction_closed')) throw err;
    }
  }
  logger.info({ admin: req.user!.id, userId: id, auctionsCleaned }, 'admin suspended an account');
  res.json({ user, auctionsCleaned });
});

adminRouter.post('/users/:id/reinstate', async (req, res) => {
  const { id } = userParams.parse(req.params);
  const user = await setStatus(id, 'active');
  logger.info({ admin: req.user!.id, userId: id }, 'admin reinstated an account');
  res.json({ user });
});
