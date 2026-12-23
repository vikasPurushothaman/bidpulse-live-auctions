import { createServer } from 'node:http';
import { aiProvider } from './ai/index.js';
import { createApp } from './app.js';
import { createAuctioneer } from './auctioneer/auctioneer.js';
import { startCloser } from './bidding/closer.js';
import { startClock } from './clock.js';
import { config, DEV_JWT_SECRET } from './config.js';
import { pool } from './db.js';
import { onAuctionChange } from './events.js';
import { startFraudWatch } from './fraud/detector.js';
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
const auctioneer = createAuctioneer({
  ai: aiProvider,
  announce: realtime.announce,
  gapMs: config.AUCTIONEER_GAP_SECONDS * 1000,
  aiTimeoutMs: config.AUCTIONEER_AI_TIMEOUT_MS,
  aiPerMinute: config.AUCTIONEER_AI_PER_MINUTE,
});
onAuctionChange(auctioneer.onChange);
const fraudWatch = startFraudWatch(config.FRAUD_CHECK_SECONDS * 1000);
onAuctionChange(fraudWatch.onChange);
const stopCloser = startCloser();

server.listen(config.PORT, () => logger.info({ port: config.PORT }, 'api listening'));

// Docker sends SIGTERM on stop: finish open requests, then exit.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    logger.info({ signal }, 'shutting down');
    stopClock();
    await stopCloser();
    await auctioneer.stop();
    await fraudWatch.stop();
    await realtime.close();
    await Promise.allSettled([pool.end(), redis.close()]);
    process.exit(0);
  });
}
