import express from 'express';
import { pinoHttp } from 'pino-http';
import { adminRouter } from './admin.js';
import { auctionsRouter } from './auctions.js';
import { authRouter } from './auth.js';
import { config } from './config.js';
import { pool } from './db.js';
import { errorHandler, notFound } from './errors.js';
import { listingRouter, photosRouter } from './listing/routes.js';
import { logger } from './logger.js';
import { paymentsRouter } from './payments/routes.js';
import { redis } from './redis.js';

const isUp = (check: Promise<unknown>) =>
  check.then(
    () => true,
    () => false,
  );

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // nginx adds the real address last; anything before that could be made up
  // Shows which server answered. The load test uses it to prove that both servers did work.
  app.use((_req, res, next) => {
    res.setHeader('X-Instance', config.INSTANCE_NAME);
    next();
  });
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/health' } }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/health', async (_req, res) => {
    const [postgres, redisUp] = await Promise.all([isUp(pool.query('SELECT 1')), isUp(redis.ping())]);
    const ok = postgres && redisUp;
    res
      .status(ok ? 200 : 503)
      .json({ status: ok ? 'ok' : 'degraded', instance: config.INSTANCE_NAME, postgres, redis: redisUp });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/auctions', auctionsRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/photos', photosRouter);
  app.use('/api/listing', listingRouter);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
