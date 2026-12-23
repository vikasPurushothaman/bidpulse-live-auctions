import pg from 'pg';
import { loadSoldItems } from '../src/listing/sold-items.js';
import { migrate } from '../src/migrate.js';
import { seed } from '../src/seed.js';

// Tests get their own fresh database, so they never touch the demo data.
export default async function setup() {
  const url = new URL(process.env.DATABASE_URL!);
  const name = url.pathname.slice(1);
  if (!name.endsWith('_test')) throw new Error(`Refusing to reset "${name}": test database names must end in _test`);
  url.pathname = '/postgres';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${name}"`);
  await client.end();

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await migrate(pool);
  await seed(pool);
  await loadSoldItems(pool);
  await pool.end();
}
