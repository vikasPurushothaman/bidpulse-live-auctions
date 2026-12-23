// One-off job run by the `migrate` container before any API server starts.
import { pool } from './db.js';
import { logger } from './logger.js';
import { migrate } from './migrate.js';
import { seed } from './seed.js';

const applied = await migrate(pool);
const seeded = await seed(pool);
logger.info({ applied, seeded }, 'database ready');
await pool.end();
