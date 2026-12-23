import { pool } from '../db.js';
import { chargePayment, expireOffer } from '../payments/sales.js';
import { loadEmail, type Email } from './emails.js';

export type Job = { kind: 'charge' | 'expire' | 'email'; id: number };
export type SendMail = (to: string, email: Email) => Promise<unknown>;

/** Everything that is waiting. The database is the to-do list, so nothing is lost if Redis or the worker stops. */
export async function findWork(): Promise<Job[]> {
  const { rows } = await pool.query(
    `(SELECT 'charge' AS kind, id FROM payments WHERE status = 'pending' ORDER BY id LIMIT 100)
     UNION ALL (SELECT 'expire', id FROM payments WHERE status = 'offered' AND offer_expires_at <= now() ORDER BY id LIMIT 100)
     UNION ALL (SELECT 'email', id FROM notifications WHERE status = 'pending' ORDER BY id LIMIT 100)`,
  );
  return rows;
}

/** Does one job. Each one is safe to repeat: it first checks that the work is still waiting. */
export async function runJob({ kind, id }: Job, send: SendMail): Promise<void> {
  if (kind === 'charge') return chargePayment(id);
  if (kind === 'expire') return void (await expireOffer(id));
  const mail = await loadEmail(id);
  if (!mail) return;
  await send(mail.to, mail.email);
  await pool.query(`UPDATE notifications SET status = 'sent', sent_at = now() WHERE id = $1`, [id]);
}
