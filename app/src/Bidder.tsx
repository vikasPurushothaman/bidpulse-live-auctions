import { useAuctionList } from './auctions';
import { useAuth } from './auth';
import { AuctionCard } from './ui';

export function Browse() {
  const { auctions, error } = useAuctionList('');
  const { user } = useAuth();
  if (!auctions) return <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>;
  const groups = [
    { title: 'Live now', list: auctions.filter((a) => a.status === 'live'), empty: 'Nothing is live right now.' },
    { title: 'Upcoming', list: auctions.filter((a) => a.status === 'scheduled'), empty: 'Nothing is planned yet.' },
  ];
  return groups.map(({ title, list, empty }) => (
    <section key={title}>
      <h2>{title}</h2>
      {list.length === 0 && <p className="muted">{empty}</p>}
      <div className="grid">
        {list.map((a) => <AuctionCard key={a.id} auction={a} userId={user!.id} />)}
      </div>
    </section>
  ));
}

export function MyBids() {
  const { auctions, error } = useAuctionList('?mine=bidding');
  const { user } = useAuth();
  if (!auctions) return <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>;
  return (
    <>
      <h1>My bids</h1>
      {auctions.length === 0 && <p className="muted">You have not bid on anything yet.</p>}
      <div className="grid">
        {auctions.map((a) => (
          <AuctionCard key={a.id} auction={a} userId={user!.id}>
            {a.status === 'live' && a.leaderId !== user!.id && <p className="bad">You've been outbid.</p>}
          </AuctionCard>
        ))}
      </div>
    </>
  );
}
