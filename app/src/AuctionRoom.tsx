import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError } from './api';
import { money, toCents, useAuction, type Auction, type AuctioneerLine, type Bid } from './auctions';
import { useAuth } from './auth';
import { useConnection } from './socket';
import { Countdown, DebugPanel, StatusBadge } from './ui';
import { photoUrl } from './photos';

export function AuctionRoom() {
  const { id } = useParams();
  return <Room key={id} id={id!} />;
}

function Room({ id }: { id: string }) {
  const { auction, bids, error, notice, lines, reload } = useAuction(id);
  const { user } = useAuth();
  const { connected } = useConnection();

  if (!auction || !bids) return <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>;
  const price = auction.currentPrice ?? auction.startingPrice;

  return (
    <>
      {!connected && <p className="banner" role="status">Connection lost. Reconnecting…</p>}
      <div className="room">
        <section className="card">
          <div className="row">
            <StatusBadge auction={auction} />
            <span className="muted">
              {auction.category} · {auction.condition} · sold by {auction.sellerName}
            </span>
          </div>
          <h1>{auction.title}</h1>
          {auction.photos.length > 0 && (
            <div className="photos">
              {auction.photos.map((name, i) => (
                <a key={name} href={photoUrl(name)} target="_blank" rel="noreferrer"><img src={photoUrl(name)} alt={`${auction.title}, photo ${i + 1}`} /></a>
              ))}
            </div>
          )}
          <p className="description">{auction.description}</p>
          <p className="price big" data-testid="price">{money(price)}</p>
          <p className="muted">
            {auction.currentPrice === null ? 'Starting price, no bids yet' : `Leader: ${auction.leaderName}`}
            {auction.hasReserve && ` · Reserve ${auction.reserveMet ? 'met' : 'not met'}`}
            {auction.reservePrice != null && ` (${money(auction.reservePrice)})`}
          </p>
          {(auction.status === 'live' || auction.status === 'scheduled') && (
            <p data-testid="countdown"><Countdown auction={auction} /></p>
          )}
          {auction.status === 'live' && (auction.finalTime || notice) && (
            <p className={auction.finalTime ? 'bad' : 'muted'} role="status">
              {auction.finalTime ? 'Final time: no more extensions.' : notice}
            </p>
          )}
          <Result auction={auction} userId={user!.id} />
          {user!.role === 'bidder' && auction.status === 'live' && (
            <BidPanel auction={auction} hasBid={bids.some((b) => b.bidderId === user!.id)} userId={user!.id} onChange={reload} />
          )}
        </section>
        <div className="side">
          <Auctioneer lines={lines} />
          <History bids={bids} total={auction.bidCount} userId={user!.id} isAdmin={user!.role === 'admin'} />
        </div>
      </div>
      <DebugPanel endsAt={auction.endsAt} />
    </>
  );
}

function Auctioneer({ lines }: { lines: AuctioneerLine[] }) {
  return (
    <section className="card auctioneer">
      <h2>Auctioneer</h2>
      {lines.length === 0 && <p className="muted">Waiting for the first bid.</p>}
      <ol aria-live="polite">
        {lines.slice(0, 5).map((line) => (
          <li key={line.id}>
            {line.text} {line.source === 'ai' && <span className="badge" title="Written by AI. Price and names were checked by code.">AI</span>}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Result({ auction, userId }: { auction: Auction; userId: string }) {
  if (auction.status === 'sold') {
    const winner = auction.winnerId === userId ? 'You won' : `Won by ${auction.leaderName}`;
    return (
      <p className="result good" role="status">
        Sold. {winner} at {money(auction.currentPrice!)}.
        {auction.winnerId === userId && <> <Link to="/bidder/payments">See the payment</Link></>}
      </p>
    );
  }
  if (auction.status === 'unsold') {
    return (
      <p className="result" role="status">
        Not sold. {auction.currentPrice === null ? 'There were no bids.' : 'The reserve price was not met.'}
      </p>
    );
  }
  return null;
}

/** Sends a bid. If the network fails, it tries again with the same bidId, so it can only count once. */
async function sendBid(auctionId: string, amount: number): Promise<void> {
  const bidId = crypto.getRandomValues(new Uint8Array(16));
  bidId[6] = (bidId[6]! & 0x0f) | 0x40;
  bidId[8] = (bidId[8]! & 0x3f) | 0x80;
  const hex = [...bidId].map((b) => b.toString(16).padStart(2, '0')).join('');
  const uuid = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  for (let attempt = 1; ; attempt++) {
    try {
      await api(`/auctions/${auctionId}/bids`, { method: 'POST', body: { bidId: uuid, amount } });
      return;
    } catch (err) {
      const answered = err instanceof ApiError && err.status < 500;
      if (answered || attempt === 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
}

function BidPanel({ auction, hasBid, userId, onChange }: { auction: Auction; hasBid: boolean; userId: string; onChange: () => void }) {
  const next = auction.minNextBid!;
  const [amount, setAmount] = useState('');
  const [max, setMax] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; bad: boolean; needsCard?: boolean } | null>(null);
  const leading = auction.leaderId === userId;

  // Clear old messages when the price moves on.
  const price = useRef(auction.currentPrice);
  useEffect(() => {
    if (price.current !== auction.currentPrice) setMessage((m) => (m?.bad ? null : m));
    price.current = auction.currentPrice;
  }, [auction.currentPrice]);

  async function run(work: () => Promise<unknown>, done: string) {
    setBusy(true);
    setMessage(null);
    try {
      await work();
      setMessage({ text: done, bad: false });
    } catch (err) {
      setMessage({ text: (err as Error).message, bad: true, needsCard: err instanceof ApiError && err.code === 'card_required' });
    }
    setBusy(false);
    onChange();
  }

  function onBid(event: FormEvent) {
    event.preventDefault();
    const cents = amount === '' ? next : toCents(amount);
    if (cents === null) return setMessage({ text: 'Enter an amount like 150 or 150.50', bad: true });
    void run(async () => {
      await sendBid(auction.id, cents);
      setAmount('');
    }, `Your bid of ${money(cents)} was placed.`);
  }

  function onMax(event: FormEvent) {
    event.preventDefault();
    const cents = toCents(max);
    if (cents === null) return setMessage({ text: 'Enter an amount like 500', bad: true });
    void run(async () => {
      await api(`/auctions/${auction.id}/max-bid`, { method: 'PUT', body: { amount: cents } });
      setMax('');
    }, 'Max bid saved.');
  }

  return (
    <div className="bid-panel">
      {leading && <p className="result good" role="status">You're winning.</p>}
      {!leading && (hasBid || auction.myMaxBid !== null) && <p className="result bad" role="status">You've been outbid.</p>}
      <form onSubmit={onBid}>
        <label>
          Your bid ($), at least {money(next)}
          <input inputMode="decimal" placeholder={String(next / 100)} value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <button disabled={busy}>Place bid</button>
      </form>
      <form onSubmit={onMax}>
        <label>
          Max bid ($), kept secret{auction.myMaxBid !== null && `. Yours is ${money(auction.myMaxBid)}`}
          <input inputMode="decimal" placeholder="We bid for you up to this" value={max} onChange={(e) => setMax(e.target.value)} />
        </label>
        <button className="secondary" disabled={busy}>Set max bid</button>
      </form>
      {message && (
        <p className={message.bad ? 'error' : 'good'} role="status">
          {message.text} {message.needsCard && <Link to="/bidder/payments">Save a card</Link>}
        </p>
      )}
    </div>
  );
}

function History({ bids, total, userId, isAdmin }: { bids: Bid[]; total: number; userId: string; isAdmin: boolean }) {
  return (
    <section className="card">
      <h2>Bids ({total})</h2>
      {bids.length === 0 && <p className="muted">No bids yet.</p>}
      <ol className="history" data-testid="history">
        {bids.slice(0, 50).map((bid) => (
          <li key={bid.id}>
            <strong>{money(bid.amount)}</strong>
            <span>
              {isAdmin ? <Link to={`/admin/users/${bid.bidderId}`}>{bid.bidderName}</Link> : bid.bidderId === userId ? 'You' : bid.bidderName}
              {bid.isProxy && <span className="muted"> (automatic)</span>}
            </span>
          </li>
        ))}
      </ol>
      {total > 50 && <p className="muted">Showing the latest 50.</p>}
    </section>
  );
}
