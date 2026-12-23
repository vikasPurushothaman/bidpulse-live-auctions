import type { Stripe, StripeCardElement } from '@stripe/stripe-js';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, usePolling } from './api';
import { money } from './auctions';
import { formatCountdown, serverNow } from './clock';
import { useTick } from './ui';

type Card = { brand: string; last4: string; pretend: boolean };
type CardInfo = { card: Card | null; stripeKey: string | null };
type Payment = {
  id: number;
  auctionId: string;
  title: string;
  amount: number;
  status: 'offered' | 'pending' | 'succeeded' | 'failed' | 'refused' | 'expired';
  reason?: string | null;
  offerExpiresAt: string | null;
  updatedAt: string;
  buyerName: string;
  isWinner: boolean;
  fee?: number;
  payout?: number;
};

const labels: Record<Payment['status'], string> = {
  offered: 'Offered', pending: 'Paying…', succeeded: 'Paid', failed: 'Card declined', refused: 'Refused', expired: 'Time ran out',
};
const StatusLabel = ({ status }: { status: Payment['status'] }) => (
  <span className={`badge ${status === 'succeeded' ? 'sold' : status === 'failed' ? 'live' : ''}`}>{labels[status]}</span>
);

function StripeCardForm({ stripeKey, onSaved }: { stripeKey: string; onSaved: () => Promise<unknown> }) {
  const box = useRef<HTMLDivElement>(null);
  const parts = useRef<{ stripe: Stripe; card: StripeCardElement } | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let gone = false;
    let card: StripeCardElement | undefined;
    // Loaded only here, so nobody contacts Stripe without opening this form.
    import('@stripe/stripe-js/pure')
      .then(({ loadStripe }) => loadStripe(stripeKey))
      .then((stripe) => {
        if (gone || !stripe || !box.current) return;
        card = stripe.elements().create('card', { hidePostalCode: true });
        card.mount(box.current);
        parts.current = { stripe, card };
        setReady(true);
      })
      .catch(() => setError('Stripe could not be loaded. Please check your connection.'));
    return () => {
      gone = true;
      card?.destroy();
    };
  }, [stripeKey]);

  async function save() {
    if (!parts.current) return;
    setBusy(true);
    setError('');
    try {
      const { clientSecret } = await api<{ clientSecret: string }>('/payments/card/setup', { method: 'POST' });
      const result = await parts.current.stripe.confirmCardSetup(clientSecret, { payment_method: { card: parts.current.card } });
      if (result.error) throw new Error(result.error.message);
      await api('/payments/card/confirm', { method: 'POST', body: { setupIntentId: result.setupIntent.id } });
      await onSaved();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  }

  return (
    <>
      <p className="muted">Use a Stripe test card: 4242 4242 4242 4242 works, 4000 0000 0000 0341 is declined later. Any future date and any CVC.</p>
      <div className="stripe-card" ref={box} />
      <button disabled={!ready || busy} onClick={() => void save()}>Save card</button>
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
}

function CardPanel() {
  const { data, error, reload } = usePolling<CardInfo>('/payments/card', 30_000);
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  if (!data) return <section className="card"><p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p></section>;
  const { card, stripeKey } = data;

  async function pretend(kind: 'works' | 'declined') {
    try {
      await api('/payments/card/pretend', { method: 'PUT', body: { kind } });
      setMessage({ text: 'Card saved.', bad: false });
    } catch (err) {
      setMessage({ text: (err as Error).message, bad: true });
    }
    await reload();
  }

  return (
    <section className="card">
      <h2>Your card</h2>
      {card ? (
        <p><strong>{card.brand.toUpperCase()} ending in {card.last4}</strong> {card.pretend && <span className="badge">Pretend card</span>}</p>
      ) : (
        <p className="bad">You have no card yet. Save one to start bidding.</p>
      )}
      <p className="muted">It is only charged when you win, or when you accept an offer. Test money only.</p>
      {stripeKey ? (
        <StripeCardForm key={stripeKey} stripeKey={stripeKey} onSaved={async () => { setMessage({ text: 'Card saved.', bad: false }); await reload(); }} />
      ) : (
        <div className="row">
          <button className="secondary" onClick={() => void pretend('works')}>Use a card that works (4242)</button>
          <button className="secondary" onClick={() => void pretend('declined')}>Use a card that is declined (0341)</button>
        </div>
      )}
      {message && <p className={message.bad ? 'error' : 'good'} role="status">{message.text}</p>}
    </section>
  );
}

function TimeLeft({ until }: { until: string }) {
  useTick(500);
  const now = serverNow();
  if (now === null) return null;
  const left = Date.parse(until) - now;
  return <span className="countdown">{left > 0 ? `${formatCountdown(left)} left to answer` : 'Time is up'}</span>;
}

export function BidderPayments() {
  const { data, error, reload } = usePolling<{ payments: Payment[] }>('/payments', 3000);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  async function answer(id: number, choice: 'accept' | 'refuse') {
    setBusy(true);
    setProblem('');
    try {
      await api(`/payments/${id}/${choice}`, { method: 'POST' });
    } catch (err) {
      setProblem((err as Error).message);
    }
    await reload();
    setBusy(false);
  }

  return (
    <>
      <h1>Payments</h1>
      <CardPanel />
      <h2>Your purchases</h2>
      {!data && <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>}
      {data?.payments.length === 0 && <p className="muted">Nothing yet. When you win an auction, the payment shows here.</p>}
      {problem && <p className="error" role="alert">{problem}</p>}
      <div className="alerts">
        {data?.payments.map((p) => (
          <article key={p.id} className="card alert">
            <div className="row">
              <h3><Link to={`/auction/${p.auctionId}`}>{p.title}</Link></h3>
              <strong>{money(p.amount)}</strong>
              <StatusLabel status={p.status} />
            </div>
            {p.status === 'offered' && (
              <>
                <p>The first buyer did not pay. You can have it for your highest bid, {money(p.amount)}.</p>
                <div className="row">
                  <button disabled={busy} onClick={() => void answer(p.id, 'accept')}>Accept and pay {money(p.amount)}</button>
                  <button className="secondary" disabled={busy} onClick={() => void answer(p.id, 'refuse')}>No, thanks</button>
                  <TimeLeft until={p.offerExpiresAt!} />
                </div>
              </>
            )}
            {p.reason && <p className="bad">{p.reason}</p>}
          </article>
        ))}
      </div>
    </>
  );
}

export function SellerSales() {
  const { data, error } = usePolling<{ payments: Payment[] }>('/payments', 3000);
  if (!data) return <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>;
  return (
    <>
      <h1>Sales</h1>
      <p className="muted">If a buyer cannot pay, the item is offered to the next bidder at their own highest bid.</p>
      <div className="card table">
        {data.payments.length === 0 ? <p className="muted">No sales yet.</p> : (
          <table>
            <thead><tr><th>Item</th><th>Buyer</th><th>Status</th><th>Price</th><th>Fee</th><th>Your payout</th></tr></thead>
            <tbody>
              {data.payments.map((p) => (
                <tr key={p.id}>
                  <td><Link to={`/auction/${p.auctionId}`}>{p.title}</Link></td>
                  <td>{p.buyerName}{!p.isWinner && ' (next bidder)'}</td>
                  <td><StatusLabel status={p.status} /></td>
                  <td>{money(p.amount)}</td>
                  <td>{p.status === 'succeeded' ? money(p.fee!) : '–'}</td>
                  <td>{p.status === 'succeeded' ? money(p.payout!) : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
