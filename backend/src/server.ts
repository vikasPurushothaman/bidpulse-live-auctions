import { createServer } from 'node:http';
import { createApp } from './app.js';
import { startCloser } from './bidding/closer.js';
import { startClock } from './clock.js';
import { config, DEV_JWT_SECRET } from './config.js';
import { pool } from './db.js';
import { onAuctionChange } from './events.js';
import { logger } from './logger.js';
import { createRealtime } from './realtime.js';
import { redis } from './redis.js';

if (config.JWT_SECRET === DEV_JWT_SECRET) {
  logger.warn('using the default JWT_SECRET; set your own in .env for anything but a local demo');
}

await redis.connect();
const stopClock = await startClock();
const server = createServer(createApp());
const realtime = await createRealtime(server);
onAuctionChange(realtime.broadcast);
const stopCloser = startCloser();

server.listen(config.PORT, () => logger.info({ port: config.PORT }, 'api listening'));

// Docker sends SIGTERM on stop: finish open requests, then exit.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    logger.info({ signal }, 'shutting down');
    stopClock();
    await stopCloser();
    await realtime.close();
    await Promise.allSettled([pool.end(), redis.close()]);
    process.exit(0);
  });
}
