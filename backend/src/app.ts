import express from 'express';
import { pinoHttp } from 'pino-http';
import { auctionsRouter } from './auctions.js';
import { authRouter } from './auth.js';
import { config } from './config.js';
import { pool } from './db.js';
import { errorHandler, notFound } from './errors.js';
import { listingRouter, photosRouter } from './listing/routes.js';
import { logger } from './logger.js';
import { redis } from './redis.js';

const isUp = (check: Promise<unknown>) =>
  check.then(
    () => true,
    () => false,
  );

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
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
  app.use('/api/photos', photosRouter);
  app.use('/api/listing', listingRouter);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
