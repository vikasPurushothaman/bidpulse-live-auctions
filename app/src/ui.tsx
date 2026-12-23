import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { money, type Auction } from './auctions';
import { bestRoundTrip, clockOffset, deviceNow, formatCountdown, getClockShift, serverNow, setClockShift } from './clock';
import { useConnection } from './socket';
import { photoUrl } from './photos';

/** Draws again a few times a second, for anything that shows time. */
export function useTick(ms = 200): void {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), ms);
    return () => clearInterval(timer);
  }, [ms]);
}

export function Countdown({ auction }: { auction: Auction }) {
  useTick();
  if (auction.status !== 'live' && auction.status !== 'scheduled') return <StatusBadge auction={auction} />;
  const now = serverNow();
  if (now === null) return <span className="muted">Syncing clock…</span>;
  const start = Date.parse(auction.startAt);
  if (now < start) return <span className="countdown">Starts in {formatCountdown(start - now)}</span>;
  const left = Date.parse(auction.endsAt) - now;
  if (left <= 0) return <span className="countdown urgent">Closing…</span>;
  return <span className={left < 30_000 ? 'countdown urgent' : 'countdown'}>{formatCountdown(left)} left</span>;
}

const labels = { scheduled: 'Upcoming', live: 'Live', sold: 'Sold', unsold: 'Not sold', cancelled: 'Cancelled' };

export function StatusBadge({ auction }: { auction: Auction }) {
  return <span className={`badge ${auction.status}`}>{labels[auction.status]}</span>;
}

export function AuctionCard({ auction, userId, children }: { auction: Auction; userId: string; children?: React.ReactNode }) {
  const open = auction.status === 'live';
  return (
    <article className="card auction-card">
      {auction.photos[0] && <img className="cover" src={photoUrl(auction.photos[0])} alt="" loading="lazy" />}
      <div className="row">
        <StatusBadge auction={auction} />
        <span className="muted">{auction.category}</span>
      </div>
      <h3>
        <Link to={`/auction/${auction.id}`}>{auction.title}</Link>
      </h3>
      <p className="price">{money(auction.currentPrice ?? auction.startingPrice)}</p>
      <p className="muted">
        {auction.currentPrice === null ? 'Starting price, no bids yet' : `${auction.bidCount} ${auction.bidCount === 1 ? 'bid' : 'bids'}`}
        {open && auction.leaderId === userId && <strong className="good"> · You're winning</strong>}
        {auction.winnerId === userId && <strong className="good"> · You won</strong>}
      </p>
      {(open || auction.status === 'scheduled') && <Countdown auction={auction} />}
      {children}
    </article>
  );
}

const seconds = (ms: number) => `${ms >= 0 ? '+' : '−'}${(Math.abs(ms) / 1000).toFixed(2)}s`;
const clockTime = (ms: number) => new Date(ms).toLocaleTimeString('en-GB');

/** Dev tool: shows how the countdown is corrected, and can fake a wrong device clock. */
export function DebugPanel({ endsAt }: { endsAt?: string }) {
  useTick(250);
  const connection = useConnection();
  const offset = clockOffset();
  const now = serverNow();
  const roundTrip = bestRoundTrip();
  return (
    <details className="card debug" open={getClockShift() !== 0 || undefined}>
      <summary>Clock and connection (dev)</summary>
      <dl>
        <dt>Connected to</dt>
        <dd>{connection.connected ? connection.instance : 'not connected'}</dd>
        <dt>This device's clock</dt>
        <dd>{clockTime(deviceNow())}</dd>
        <dt>Server clock</dt>
        <dd>{now === null ? '…' : clockTime(now)}</dd>
        <dt>Device is off by</dt>
        <dd>{offset === null ? '…' : seconds(-offset)}</dd>
        <dt>Best round trip</dt>
        <dd>{roundTrip === null ? '…' : `${Math.round(roundTrip)} ms`}</dd>
        {endsAt && now !== null && (
          <>
            <dt>Countdown with sync</dt>
            <dd>{formatCountdown(Date.parse(endsAt) - now)}</dd>
            <dt>Without sync it would say</dt>
            <dd>{formatCountdown(Date.parse(endsAt) - deviceNow())}</dd>
          </>
        )}
      </dl>
      <div className="row">
        Fake clock error:
        {[-120_000, 0, 120_000].map((ms) => (
          <button key={ms} className={getClockShift() === ms ? '' : 'secondary'} onClick={() => setClockShift(ms)}>
            {ms === 0 ? 'Off' : `${ms > 0 ? '+' : '−'}2 min`}
          </button>
        ))}
      </div>
    </details>
  );
}
