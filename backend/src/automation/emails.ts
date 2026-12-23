import { usd } from '../auctioneer/lines.js';
import { config } from '../config.js';
import { pool } from '../db.js';
import { suggestPrice } from '../listing/price.js';
import type { EmailType } from '../payments/sales.js';

export type EmailFacts = {
  type: EmailType;
  name: string; // who gets the email
  title: string;
  auctionId: string;
  sellerName: string;
  startingPrice: number;
  highestBid: number | null;
  payload: { paymentId?: number; amount?: number; fee?: number; card?: string; reason?: string; expiresAt?: string };
  suggestedStart?: number | null; // from similar sold items
  sentOn: Date;
};
export type Email = { subject: string; text: string; html: string };

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const day = (date: Date) => date.toISOString().slice(0, 10);

/** The relisting tip is worked out by code: never above the old price, and the reason is always given. */
export function relistTip(f: Pick<EmailFacts, 'startingPrice' | 'highestBid' | 'suggestedStart'>): string {
  if (f.highestBid !== null) {
    return `The highest bid was ${usd(f.highestBid)}, below your reserve price. If that is acceptable, list it again with a reserve of ${usd(f.highestBid)} or less.`;
  }
  const lower = Math.max(100, Math.round((f.startingPrice * 0.8) / 100) * 100);
  const similar = f.suggestedStart != null && f.suggestedStart < f.startingPrice ? f.suggestedStart : null;
  return similar !== null
    ? `Nobody bid at ${usd(f.startingPrice)}. Based on similar sold items, try starting at ${usd(similar)}.`
    : `Nobody bid at ${usd(f.startingPrice)}. Try starting about 20% lower, at ${usd(lower)}.`;
}

/** Facts in, email out. No database here, so every email can be tested. */
export function writeEmail(f: EmailFacts): Email {
  const { amount = 0, fee = 0, paymentId = 0, card = '', reason = '', expiresAt } = f.payload;
  const room = `${config.APP_URL}/auction/${f.auctionId}`;
  const number = `INV-${String(paymentId).padStart(6, '0')}`;
  let subject: string;
  let lines: string[];
  let rows: [string, string][] = [];
  let link = room;

  switch (f.type) {
    case 'won':
      subject = `You won: ${f.title}`;
      lines = [`Your bid of ${usd(amount)} won. We are now charging your saved card, and the invoice will follow.`];
      break;
    case 'receipt':
      subject = `Invoice ${number}: ${f.title}`;
      lines = ['Thank you. Your payment went through.'];
      rows = [['Invoice', number], ['Date', day(f.sentOn)], ['Item', f.title], ['Sold by', f.sellerName], ['Paid with', card], ['Total', usd(amount)]];
      break;
    case 'payout':
      subject = `Sold: ${f.title}`;
      lines = ['Your item is sold and paid.'];
      rows = [['Item', f.title], ['Sale price', usd(amount)], [`Our fee (${config.PLATFORM_FEE_PERCENT}%)`, `-${usd(fee)}`], ['Your payout', usd(amount - fee)]];
      link = `${config.APP_URL}/seller/sales`;
      break;
    case 'payment_failed':
      subject = `Payment failed: ${f.title}`;
      lines = [`We could not charge ${usd(amount)}. Reason: ${reason}`, 'The item is now offered to the next bidder. Please check your saved card before you bid again.'];
      link = `${config.APP_URL}/bidder/payments`;
      break;
    case 'second_chance':
      subject = `You can still get it: ${f.title}`;
      lines = [
        `The first buyer did not pay. The item is yours for your highest bid, ${usd(amount)}, if you want it.`,
        `Please answer before ${new Date(expiresAt ?? f.sentOn).toUTCString()}. Nothing is charged unless you accept.`,
      ];
      link = `${config.APP_URL}/bidder/payments`;
      break;
    case 'sale_failed':
      subject = `Not paid: ${f.title}`;
      lines = ['None of the bidders paid for your item, so it is still yours.', 'You can list it again at any time.'];
      link = `${config.APP_URL}/seller/new`;
      break;
    case 'relist':
      subject = `Not sold: ${f.title}`;
      lines = ['Your auction ended without a sale.', relistTip(f)];
      link = `${config.APP_URL}/seller/new`;
      break;
  }

  const text = [`Hello ${f.name},`, ...lines, ...(rows.length ? [rows.map(([k, v]) => `${k}: ${v}`).join('\n')] : []), link, 'BidPulse (test money only)'].join('\n\n');
  const table = rows
    .map(([k, v]) => `<tr><td style="padding:6px 24px 6px 0;color:#5b6472">${escape(k)}</td><td style="padding:6px 0"><strong>${escape(v)}</strong></td></tr>`)
    .join('');
  const html = `<div style="font-family:system-ui,sans-serif;max-width:520px;color:#1c2430">
<h2>${escape(subject)}</h2>
<p>Hello ${escape(f.name)},</p>
${lines.map((l) => `<p>${escape(l)}</p>`).join('\n')}
${table && `<table style="border-collapse:collapse">${table}</table>`}
<p><a href="${escape(link)}">Open BidPulse</a></p>
<p style="color:#5b6472;font-size:13px">BidPulse. Test money only.</p>
</div>`;
  return { subject, text, html };
}

/** Collects what one saved notification needs. Null if it was already sent. */
export async function loadEmail(notificationId: number): Promise<{ to: string; email: Email } | null> {
  const { rows } = await pool.query(
    `SELECT n.type, n.payload, n.auction_id AS "auctionId", u.name, u.email, i.title, i.category, i.condition, s.name AS "sellerName",
            a.starting_price AS "startingPrice", a.current_price AS "highestBid", now() AS "sentOn"
     FROM notifications n JOIN users u ON u.id = n.user_id JOIN auctions a ON a.id = n.auction_id
     JOIN items i ON i.id = a.item_id JOIN users s ON s.id = i.seller_id
     WHERE n.id = $1 AND n.status = 'pending'`,
    [notificationId],
  );
  const row = rows[0];
  if (!row) return null;
  let suggestedStart: number | null = null;
  if (row.type === 'relist' && row.highestBid === null) {
    const sold = await pool.query(
      `SELECT id, title, category, condition, brand, final_price AS "finalPrice", sold_at::text AS "soldAt" FROM sold_items WHERE category = $1`,
      [row.category],
    );
    suggestedStart = suggestPrice(row, sold.rows).suggestedStart;
  }
  return { to: row.email, email: writeEmail({ ...row, suggestedStart }) };
}
