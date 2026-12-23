import pg from 'pg';
import { config } from './config.js';
import { logger } from './logger.js';

// Postgres returns BIGINT as a string. Our cents and ids are far below 2^53, so numbers are safe.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 20, lock_timeout: 5000 });

// Without this listener, a dropped idle connection would crash the process.
pool.on('error', (err) => logger.error({ err }, 'idle postgres connection failed'));

/** Runs `work` in one transaction: everything is saved, or nothing is. */
export async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    // If even the rollback fails, throw the connection away instead of reusing it.
    await client.query('ROLLBACK').catch((e) => (broken = e));
    throw err;
  } finally {
    client.release(broken);
  }
}
