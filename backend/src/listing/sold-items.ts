import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { z } from 'zod';
import { CATEGORIES, CONDITIONS } from './options.js';

const row = z.object({
  title: z.string().min(1),
  category: z.enum(CATEGORIES),
  condition: z.enum(CONDITIONS),
  brand: z.string().transform((b) => b || null),
  final_price: z.coerce.number().int().positive().transform((usd) => usd * 100),
  sold_at: z.iso.date(),
});

/** Reads our own simple CSV file: one header line, and no commas inside a value. */
export function parseSoldItems(csv: string) {
  return csv.trim().split('\n').slice(1).map((line, i) => {
    const [title, category, condition, brand, final_price, sold_at, extra] = line.trim().split(',');
    const result = row.safeParse({ title, category, condition, brand, final_price, sold_at });
    if (!result.success || extra !== undefined) throw new Error(`sold-items.csv line ${i + 2} is not valid: ${line}`);
    return result.data;
  });
}

/** Fills the table once. Also works for a database that was created before this feature. */
export async function loadSoldItems(pool: Pool): Promise<number> {
  const rows = parseSoldItems(await readFile(new URL('../../data/sold-items.csv', import.meta.url), 'utf8'));
  const { rowCount } = await pool.query(
    `INSERT INTO sold_items (title, category, condition, brand, final_price, sold_at)
     SELECT title, category, condition, brand, final_price, sold_at
     FROM jsonb_to_recordset($1::jsonb)
       AS r(title text, category text, condition text, brand text, final_price bigint, sold_at date)
     WHERE NOT EXISTS (SELECT 1 FROM sold_items)`,
    [JSON.stringify(rows)],
  );
  return rowCount ?? 0;
}
