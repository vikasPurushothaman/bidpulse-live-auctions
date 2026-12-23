import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from './api';
import { money } from './auctions';

type AlertStatus = 'open' | 'confirmed' | 'dismissed';
type Alert = {
  id: number;
  score: number;
  signals: { code: string; points: number; text: string }[];
  status: AlertStatus;
  createdAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
  auctionId: string;
  auctionTitle: string;
  auctionStatus: string;
  bidderId: string;
  bidderName: string;
  bidderStatus: 'active' | 'suspended';
  sellerName: string;
};
type Person = {
  user: { id: string; name: string; email: string; role: string; status: 'active' | 'suspended'; createdAt: string };
  auctions: {
    id: string; title: string; status: string; sellerName: string; price: number | null; leading: boolean;
    bids: number; cancelled: number; best: number | null; lastBidAt: string;
  }[];
  alerts: Alert[];
  sharedWith: { id: string; name: string; role: string; kinds: ('device' | 'network')[] }[];
};

const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

/** Loads now and then every few seconds. An answer for an older request is ignored. */
function usePolling<T>(path: string) {
  const [state, setState] = useState<{ path: string; data: T | null; error: string }>({ path, data: null, error: '' });
  const load = useCallback(
    () =>
      api<T>(path).then(
        (data) => setState({ path, data, error: '' }),
        (err) => setState((s) => ({ path, data: s.path === path ? s.data : null, error: (err as Error).message })),
      ),
    [path],
  );
  useEffect(() => {
    void load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);
  return { data: state.path === path ? state.data : null, error: state.error, reload: load };
}

/** Asks once more before doing something that affects a customer. */
function ConfirmButton({ label, question, onConfirm }: { label: string; question: string; onConfirm: () => Promise<unknown> }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!asking) return <button className="secondary danger" onClick={() => setAsking(true)}>{label}</button>;
  return (
    <span className="confirm" role="group" aria-label={question}>
      {question}
      <button className="danger" disabled={busy} onClick={() => { setBusy(true); void onConfirm().finally(() => { setBusy(false); setAsking(false); }); }}>Yes</button>
      <button className="secondary" disabled={busy} onClick={() => setAsking(false)}>No</button>
    </span>
  );
}

function useAction(reload: () => Promise<unknown>) {
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  const act = async (work: () => Promise<string>) => {
    try {
      setMessage({ text: await work(), bad: false });
    } catch (err) {
      setMessage({ text: (err as Error).message, bad: true });
    }
    await reload();
  };
  return { act, note: message && <p className={message.bad ? 'error' : 'good'} role="status">{message.text}</p> };
}

function AlertCard({ alert, onDecide, showBidder }: { alert: Alert; onDecide: (status: AlertStatus) => void; showBidder: boolean }) {
  return (
    <article className="card alert">
      <div className="row">
        <span className={`score ${alert.score >= 75 ? 'high' : ''}`}>{alert.score}</span>
        <h3>
          {showBidder && <><Link to={`/admin/users/${alert.bidderId}`}>{alert.bidderName}</Link> in </>}
          <Link to={`/auction/${alert.auctionId}`}>{alert.auctionTitle}</Link>
        </h3>
        {alert.auctionStatus === 'live' && <span className="badge live">Live</span>}
        {showBidder && alert.bidderStatus === 'suspended' && <span className="badge">Suspended</span>}
      </div>
      <p className="muted">Seller: {alert.sellerName} · {when(alert.createdAt)}</p>
      <ul className="reasons">
        {alert.signals.map((s) => <li key={s.code}><strong>+{s.points}</strong> {s.text}</li>)}
      </ul>
      <div className="row">
        {alert.status === 'open' ? (
          <>
            <button onClick={() => onDecide('confirmed')}>Confirm fraud</button>
            <button className="secondary" onClick={() => onDecide('dismissed')}>False alarm</button>
          </>
        ) : (
          <>
            <span className="muted">
              {alert.status === 'confirmed' ? 'Confirmed' : 'Marked as a false alarm'} by {alert.reviewedBy}
              {alert.reviewedAt && `, ${when(alert.reviewedAt)}`}
            </span>
            <button className="secondary" onClick={() => onDecide('open')}>Open again</button>
          </>
        )}
      </div>
    </article>
  );
}

const decide = async (id: number, status: AlertStatus) => {
  await api(`/admin/alerts/${id}`, { method: 'PUT', body: { status } });
  return status === 'confirmed' ? 'Confirmed. You can suspend the account on the bidder page.' : status === 'dismissed' ? 'Marked as a false alarm.' : 'The alert is open again.';
};

const tabs: [AlertStatus, string][] = [['open', 'To review'], ['confirmed', 'Confirmed'], ['dismissed', 'False alarms']];

export function FraudAlerts() {
  const [tab, setTab] = useState<AlertStatus>('open');
  const { data, error, reload } = usePolling<{ alerts: Alert[] }>(`/admin/alerts?status=${tab}`);
  const { act, note } = useAction(reload);
  return (
    <>
      <h1>Fraud alerts</h1>
      <p className="muted">Each alert shows the reasons and their points. The computer only warns: you decide.</p>
      <div className="row">
        {tabs.map(([key, label]) => (
          <button key={key} className={tab === key ? '' : 'secondary'} aria-pressed={tab === key} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      {note}
      {!data && <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>}
      {data?.alerts.length === 0 && <p className="muted">Nothing here.</p>}
      <div className="alerts">
        {data?.alerts.map((a) => <AlertCard key={a.id} alert={a} showBidder onDecide={(s) => void act(() => decide(a.id, s))} />)}
      </div>
    </>
  );
}

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <p><span className="muted">{label}</span><br />{children}</p>
);

export function PersonPage() {
  const { id } = useParams();
  const { data, error, reload } = usePolling<Person>(`/admin/users/${id}`);
  const { act, note } = useAction(reload);
  if (!data) return <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>;
  const { user, auctions, alerts, sharedWith } = data;
  const suspended = user.status === 'suspended';
  const ended = auctions.filter((a) => a.status === 'sold' || a.status === 'unsold');

  return (
    <>
      <p><Link to="/admin">← All alerts</Link></p>
      <section className="card">
        <div className="row">
          <h1>{user.name}</h1>
          {suspended && <span className="badge live">Suspended</span>}
          {suspended ? (
            <button onClick={() => void act(async () => { await api(`/admin/users/${user.id}/reinstate`, { method: 'POST' }); return `${user.name} can use the account again.`; })}>Allow again</button>
          ) : (
            user.role !== 'admin' && (
              <ConfirmButton
                label="Suspend account"
                question="Suspend and remove all bids in live auctions?"
                onConfirm={() => act(async () => {
                  const res = await api<{ auctionsCleaned: number }>(`/admin/users/${user.id}/suspend`, { method: 'POST' });
                  return `${user.name} is suspended. Bids removed from ${res.auctionsCleaned} live auction${res.auctionsCleaned === 1 ? '' : 's'}.`;
                })}
              />
            )
          )}
        </div>
        {note}
        <div className="facts">
          <Fact label="Role">{user.role}</Fact>
          <Fact label="Member since">{when(user.createdAt)}</Fact>
          <Fact label="Auctions joined">{auctions.length}{auctions.length === 100 && '+'}</Fact>
          <Fact label="Led at the end">{ended.filter((a) => a.leading).length} of {ended.length}</Fact>
          <Fact label="Same browser or network as">
            {sharedWith.length === 0 ? 'nobody' : sharedWith.map((s, i) => (
              <span key={s.id}>{i > 0 && ', '}<Link to={`/admin/users/${s.id}`}>{s.name}</Link> ({s.role}, {s.kinds.includes('device') ? 'browser' : 'network'})</span>
            ))}
          </Fact>
        </div>
      </section>
      <h2>Bidding history</h2>
      <div className="card table">
        {auctions.length === 0 ? <p className="muted">No bids yet.</p> : (
          <table>
            <thead><tr><th>Auction</th><th>Seller</th><th>Status</th><th>Bids</th><th>Highest bid</th><th>Price</th><th>Leader</th><th></th></tr></thead>
            <tbody>
              {auctions.map((a) => (
                <tr key={a.id}>
                  <td><Link to={`/auction/${a.id}`}>{a.title}</Link></td>
                  <td>{a.sellerName}</td>
                  <td>{a.status}</td>
                  <td>{a.bids}{a.cancelled > 0 && ` (+${a.cancelled} cancelled)`}</td>
                  <td>{a.best === null ? '–' : money(a.best)}</td>
                  <td>{a.price === null ? '–' : money(a.price)}</td>
                  <td>{a.leading ? 'yes' : 'no'}</td>
                  <td>
                    {a.status === 'live' && a.bids > 0 && (
                      <ConfirmButton
                        label="Cancel bids"
                        question="Cancel all their bids here?"
                        onConfirm={() => act(async () => {
                          await api(`/admin/auctions/${a.id}/bidders/${user.id}/cancel-bids`, { method: 'POST' });
                          return `Bids on ${a.title} cancelled. The price was worked out again.`;
                        })}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <h2>Alerts</h2>
      {alerts.length === 0 && <p className="muted">No alerts.</p>}
      <div className="alerts">
        {alerts.map((a) => <AlertCard key={a.id} alert={a} showBidder={false} onDecide={(s) => void act(() => decide(a.id, s))} />)}
      </div>
    </>
  );
}
