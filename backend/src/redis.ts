import { createClient } from 'redis';
import { config } from './config.js';
import { logger } from './logger.js';

// disableOfflineQueue: fail fast when Redis is down instead of hanging requests.
export const redis = createClient({ url: config.REDIS_URL, disableOfflineQueue: true });

redis.on('error', (err) => logger.error({ err }, 'redis error'));
