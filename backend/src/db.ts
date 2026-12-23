import pg from 'pg';
import { config } from './config.js';
import { logger } from './logger.js';

// Postgres returns BIGINT as a string. Our cents and ids are far below 2^53, so numbers are safe.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 20 });

// Without this listener, a dropped idle connection would crash the process.
pool.on('error', (err) => logger.error({ err }, 'idle postgres connection failed'));
