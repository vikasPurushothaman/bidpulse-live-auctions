import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from './api';
import { toCents, useAuctionList, type Auction } from './auctions';
import { useAuth } from './auth';
import { ListingHelper, PriceAdvice, type Draft, type Price } from './ListingHelper';
import { AuctionCard } from './ui';

export function MyAuctions() {
  const { auctions, error } = useAuctionList('?mine=selling');
  const { user } = useAuth();
  if (!auctions) return <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>;
  return (
    <>
      <div className="row">
        <h1>My auctions</h1>
        <Link className="button" to="/seller/new">New auction</Link>
      </div>
      {auctions.length === 0 && <p className="muted">You have no auctions yet.</p>}
      <div className="grid">
        {auctions.map((a) => (
          <AuctionCard key={a.id} auction={a} userId={user!.id}>
            {a.status === 'scheduled' && <Link to={`/seller/${a.id}/edit`}>Edit</Link>}
          </AuctionCard>
        ))}
      </div>
    </>
  );
}

const categories = ['Books', 'Cameras', 'Furniture', 'Games', 'Instruments', 'Jewellery', 'Watches', 'Other'];
const conditions = ['New', 'Very good', 'Good', 'Fair', 'Poor'];
const units = { minutes: 60, hours: 3600, days: 86400 };
type Unit = keyof typeof units;

const empty = {
  title: '', description: '', category: 'Other', condition: 'Good',
  startingPrice: '', reservePrice: '', startAt: '', length: '2', unit: 'minutes' as Unit,
};

/** "2026-01-31T10:00" in the user's own time zone, as the date field wants it. */
function toLocalInput(iso: string): string {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function fromAuction(a: Auction): typeof empty {
  const secs = Math.round((Date.parse(a.endsAt) - Date.parse(a.startAt)) / 1000);
  const unit: Unit = secs % 86400 === 0 ? 'days' : secs % 3600 === 0 ? 'hours' : 'minutes';
  return {
    title: a.title, description: a.description, category: a.category, condition: a.condition,
    startingPrice: String(a.startingPrice / 100),
    reservePrice: a.reservePrice == null ? '' : String(a.reservePrice / 100),
    startAt: toLocalInput(a.startAt), length: String(secs / units[unit]), unit,
  };
}

export function AuctionForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [form, setForm] = useState(empty);
  const [ready, setReady] = useState(!id);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [photos, setPhotos] = useState<string[]>([]);
  const [price, setPrice] = useState<Price | null>(null);
  // What the AI saw. It helps to find better matches, and is only used for the draft it belongs to.
  const [seen, setSeen] = useState<{ category: string; brand: string | null; details: string[] } | null>(null);

  useEffect(() => {
    if (!id) return;
    api<{ auction: Auction }>(`/auctions/${id}`)
      .then(({ auction }) => {
        setForm(fromAuction(auction));
        setPhotos(auction.photos);
        setReady(true);
      })
      .catch((err: Error) => setError(err.message));
  }, [id]);

  const field = (name: keyof typeof empty) => ({
    value: form[name],
    onChange: (e: { target: { value: string } }) => setForm((f) => ({ ...f, [name]: e.target.value })),
  });

  async function findPrice(item: { title: string; category: string; condition: string }, hints = seen) {
    const extra = hints?.category === item.category ? { brand: hints.brand, details: hints.details } : {};
    const { title, category, condition } = item;
    setPrice(await api<Price>('/listing/price', { method: 'POST', body: { title, category, condition, ...extra } }));
  }

  function onDraft(draft: Draft) {
    const facts = [...(draft.brand ? [{ name: 'Brand', value: draft.brand }] : []), ...draft.attributes];
    const { title, category, condition } = draft;
    const description = [draft.description, facts.map((f) => `${f.name}: ${f.value}`).join('\n')].filter(Boolean).join('\n\n');
    setForm((f) => ({ ...f, title, description, category, condition }));
    const hints = { category, brand: draft.brand, details: draft.attributes.map((a) => a.value) };
    setSeen(hints);
    setPrice(null);
    findPrice(draft, hints).catch((err: Error) => setError(err.message));
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const startingPrice = toCents(form.startingPrice);
    const reservePrice = form.reservePrice.trim() === '' ? null : toCents(form.reservePrice);
    if (startingPrice === null || (form.reservePrice.trim() !== '' && reservePrice === null)) {
      return setError('Enter prices like 100 or 99.50');
    }
    if (reservePrice !== null && reservePrice < startingPrice) {
      return setError('The reserve price cannot be below the starting price');
    }
    setBusy(true);
    setError('');
    try {
      const { auction } = await api<{ auction: Auction }>(id ? `/auctions/${id}` : '/auctions', {
        method: id ? 'PUT' : 'POST',
        body: {
          title: form.title, description: form.description, category: form.category, condition: form.condition,
          photos, startingPrice, reservePrice,
          startAt: form.startAt ? new Date(form.startAt).toISOString() : null,
          durationSeconds: Math.round(Number(form.length) * units[form.unit]),
        },
      });
      navigate(`/auction/${auction.id}`);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  if (!ready) return <p className={error ? 'error' : 'muted'}>{error || 'Loading…'}</p>;
  return (
    <section className="card">
      <h1>{id ? 'Edit auction' : 'New auction'}</h1>
      <form className="auction-form" onSubmit={onSubmit}>
        <ListingHelper photos={photos} setPhotos={setPhotos} hasText={!!(form.title || form.description)} onDraft={onDraft} onBusy={setBusy} />
        <label className="wide">Title<input required minLength={3} maxLength={120} {...field('title')} /></label>
        <label className="wide">Description<textarea rows={4} maxLength={5000} {...field('description')} /></label>
        <label>
          Category
          <select {...field('category')}>{withCurrent(categories, form.category).map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        <label>
          Condition
          <select {...field('condition')}>{withCurrent(conditions, form.condition).map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        <div className="wide">
          <button type="button" className="secondary" disabled={busy || form.title.trim() === ''}
            onClick={() => { setError(''); findPrice(form).catch((err: Error) => setError(err.message)); }}>
            Suggest a price from sold items
          </button>
        </div>
        {price && <PriceAdvice price={price} onUse={(c) => setForm((f) => ({ ...f, startingPrice: String(c / 100) }))} />}
        <label>Starting price ($)<input required inputMode="decimal" {...field('startingPrice')} /></label>
        <label>Reserve price ($), optional and hidden<input inputMode="decimal" {...field('reservePrice')} /></label>
        <label>Start time (empty = now)<input type="datetime-local" {...field('startAt')} /></label>
        <label>
          Length
          <span className="row">
            <input required type="number" min="0.5" step="any" {...field('length')} />
            <select aria-label="Length unit" {...field('unit')}>{Object.keys(units).map((u) => <option key={u}>{u}</option>)}</select>
          </span>
        </label>
        <button disabled={busy}>{id ? 'Save changes' : 'Publish auction'}</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

const withCurrent = (options: string[], current: string) => (options.includes(current) ? options : [current, ...options]);
