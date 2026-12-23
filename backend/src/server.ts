import { createApp } from './app.js';
import { startCloser } from './bidding/closer.js';
import { config, DEV_JWT_SECRET } from './config.js';
import { pool } from './db.js';
import { logger } from './logger.js';
import { redis } from './redis.js';

if (config.JWT_SECRET === DEV_JWT_SECRET) {
  logger.warn('using the default JWT_SECRET; set your own in .env for anything but a local demo');
}

await redis.connect();
const server = createApp().listen(config.PORT, (err) => {
  if (err) throw err;
  logger.info({ port: config.PORT }, 'api listening');
});
const stopCloser = startCloser();

// Docker sends SIGTERM on stop: finish open requests, then exit.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    logger.info({ signal }, 'shutting down');
    const closerDone = stopCloser();
    server.close(async () => {
      await closerDone;
      await Promise.allSettled([pool.end(), redis.close()]);
      process.exit(0);
    });
  });
}
