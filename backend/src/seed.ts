import bcrypt from 'bcryptjs';
import type { Pool } from 'pg';
import { giveMockCards } from './payments/cards.js';

// Public demo password, also used by the one-click login buttons in the web app.
export const DEMO_PASSWORD = 'demo1234';

const users = [
  ['admin@demo.com', 'Ada Admin', 'admin'],
  ['seller@demo.com', 'Sam Seller', 'seller'],
  ['seller2@demo.com', 'Sofia Seller', 'seller'],
  ['bidder@demo.com', 'Bella Bidder', 'bidder'],
  ['bidder2@demo.com', 'Ben Bidder', 'bidder'],
  ['bidder3@demo.com', 'Chen Bidder', 'bidder'],
] as const;

// Prices in dollars here for easy reading; saved as cents. Times are minutes from now.
const auctions = [
  { seller: 'seller@demo.com', title: 'Canon AE-1 film camera', category: 'Cameras', condition: 'Good', start: 0, length: 120, price: 100, reserve: 180 },
  { seller: 'seller@demo.com', title: 'Omega Seamaster watch (1968)', category: 'Watches', condition: 'Good', start: 0, length: 240, price: 600, reserve: 1100 },
  { seller: 'seller2@demo.com', title: 'Fender Stratocaster guitar', category: 'Instruments', condition: 'Very good', start: 0, length: 1440, price: 400, reserve: null },
  { seller: 'seller@demo.com', title: 'Eames-style lounge chair', category: 'Furniture', condition: 'Fair', start: 60, length: 60, price: 250, reserve: 400 },
  { seller: 'seller2@demo.com', title: 'First-print fantasy novel', category: 'Books', condition: 'Very good', start: 180, length: 120, price: 50, reserve: null },
  { seller: 'seller2@demo.com', title: 'Nintendo Game Boy (1989)', category: 'Games', condition: 'Good', start: 1440, length: 120, price: 40, reserve: 70 },
];

/** Adds demo data to an empty database. Returns false if there is already data. */
export async function seed(pool: Pool): Promise<boolean> {
  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT 1 FROM users LIMIT 1');
    if (existing.rowCount) {
      await client.query('ROLLBACK');
      return false;
    }
    const ids = new Map<string, string>();
    for (const [email, name, role] of users) {
      const { rows } = await client.query(
        'INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, $3, $4) RETURNING id',
        [email, name, role, passwordHash],
      );
      ids.set(email, rows[0].id);
    }
    // Chen has no card yet, to show that bidding needs one.
    await giveMockCards(client, [ids.get('bidder@demo.com')!, ids.get('bidder2@demo.com')!]);
    for (const a of auctions) {
      const item = await client.query(
        `INSERT INTO items (seller_id, title, description, category, condition)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [ids.get(a.seller), a.title, `Demo listing: ${a.title}.`, a.category, a.condition],
      );
      await client.query(
        `INSERT INTO auctions (item_id, status, start_at, ends_at, max_end_at, starting_price, reserve_price)
         VALUES ($1, $2,
                 now() + make_interval(mins => $3::int),
                 now() + make_interval(mins => $3::int + $4::int),
                 now() + make_interval(mins => $3::int + $4::int + 10),
                 $5, $6)`,
        [item.rows[0].id, a.start === 0 ? 'live' : 'scheduled', a.start, a.length, a.price * 100, a.reserve && a.reserve * 100],
      );
    }
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
