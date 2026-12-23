import express, { Router } from 'express';
import { z } from 'zod';
import { aiProvider } from '../ai/index.js';
import { requireAuth, requireRole } from '../auth.js';
import { pool } from '../db.js';
import { AppError, notFound } from '../errors.js';
import { draftFromPhotos, MOCK_DRAFT, type Draft } from './draft.js';
import { CATEGORIES } from './options.js';
import { loadPhoto, photoList, photoName, photoPath, savePhoto } from './photos.js';
import { suggestPrice, type SoldItem } from './price.js';

export const photosRouter = Router();

/** One photo per request, as the raw request body. */
photosRouter.post('/', requireAuth, requireRole('seller'), express.raw({ type: 'image/*', limit: '5mb' }), async (req, res) => {
  res.status(201).json({ photo: await savePhoto(req.body) });
});

// Public, because an <img> tag cannot send a login token. The random name never changes, so it can be cached.
photosRouter.get('/:name', (req, res, next) => {
  const name = photoName.safeParse(req.params.name);
  if (!name.success) return notFound(req, res, next);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(photoPath(name.data), { immutable: true, maxAge: '1y' }, (err) => {
    if (err && !res.headersSent) next(new AppError(404, 'not_found', 'Photo not found'));
  });
});

export const listingRouter = Router();
listingRouter.use(requireAuth, requireRole('seller'));

listingRouter.post('/draft', async (req, res) => {
  const { photos } = z.object({ photos: photoList.min(1) }).parse(req.body);
  const images = await Promise.all(photos.map(loadPhoto));
  if (!aiProvider) return void res.json({ source: 'mock', draft: MOCK_DRAFT });
  let draft: Draft;
  try {
    draft = await draftFromPhotos(aiProvider, images);
  } catch {
    // Already logged. The seller can always go on without the AI.
    throw new AppError(502, 'ai_unavailable', 'The AI could not write a draft right now. Please fill in the form yourself, or try again later.');
  }
  if (!draft.itemVisible) {
    throw new AppError(422, 'no_item', 'The AI could not see a clear item in these photos. Try a clearer photo, or fill in the form yourself.');
  }
  res.json({ source: aiProvider.name, draft });
});

const priceBody = z.object({
  title: z.string().trim().min(1).max(120),
  category: z.enum(CATEGORIES),
  condition: z.string().trim().min(1).max(60),
  brand: z.string().max(60).nullable().default(null),
  details: z.array(z.string().max(100)).max(8).default([]),
});

listingRouter.post('/price', async (req, res) => {
  const query = priceBody.parse(req.body);
  const { rows } = await pool.query<SoldItem>(
    `SELECT id, title, category, condition, brand, final_price AS "finalPrice", sold_at::text AS "soldAt"
     FROM sold_items WHERE category = $1`,
    [query.category],
  );
  res.json(suggestPrice(query, rows));
});
