import { useState, type ChangeEvent } from 'react';
import { api } from './api';
import { money } from './auctions';
import { MAX_PHOTOS, photoUrl, uploadPhoto } from './photos';

export type Draft = {
  title: string;
  description: string;
  category: string;
  condition: string;
  brand: string | null;
  attributes: { name: string; value: string }[];
};
export type Price = {
  basis: 'same_condition' | 'any_condition' | 'none';
  comparables: { id: number; title: string; condition: string; finalPrice: number; soldAt: string }[];
  median: number | null;
  low: number | null;
  high: number | null;
  suggestedStart: number | null;
  rough: boolean;
  explanation: string;
};

type Props = {
  photos: string[];
  setPhotos: (change: (photos: string[]) => string[]) => void;
  hasText: boolean;
  onDraft: (draft: Draft) => void;
  onBusy: (busy: boolean) => void;
};

/** Photo upload and the "write it for me" button. */
export function ListingHelper({ photos, setPhotos, hasText, onDraft, onBusy }: Props) {
  const [working, setWorking] = useState('');
  const [message, setMessage] = useState<{ kind: 'error' | 'banner'; text: string } | null>(null);

  async function run(label: string, task: () => Promise<void>) {
    setWorking(label);
    setMessage(null);
    onBusy(true);
    try {
      await task();
    } catch (err) {
      setMessage({ kind: 'error', text: (err as Error).message });
    } finally {
      setWorking('');
      onBusy(false);
    }
  }

  function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    event.target.value = ''; // so the same file can be chosen again
    if (!files.length) return;
    void run('Uploading photos…', async () => {
      const room = MAX_PHOTOS - photos.length;
      for (const file of files.slice(0, room)) {
        const name = await uploadPhoto(file);
        setPhotos((all) => [...all, name]);
      }
      if (files.length > room) setMessage({ kind: 'error', text: `You can add up to ${MAX_PHOTOS} photos. The others were skipped.` });
    });
  }

  const write = () =>
    run('The AI is looking at your photos. This can take up to a minute…', async () => {
      const { source, draft } = await api<{ source: string; draft: Draft }>('/listing/draft', { method: 'POST', body: { photos } });
      onDraft(draft);
      setMessage({
        kind: 'banner',
        text:
          source === 'mock'
            ? 'Example draft: no AI key is set, so this text does not describe your photos.'
            : 'Draft written by AI from your photos. It can be wrong, so please check everything before you publish.',
      });
    });

  return (
    <div className="wide listing-helper">
      <div className="photos">
        {photos.map((name, i) => (
          <figure key={name}>
            <img src={photoUrl(name)} alt={`Photo ${i + 1}`} />
            <button type="button" className="secondary" disabled={!!working} aria-label={`Remove photo ${i + 1}`} onClick={() => setPhotos((all) => all.filter((p) => p !== name))}>
              Remove
            </button>
          </figure>
        ))}
      </div>
      <div className="row">
        <label className="file">
          Photos (up to {MAX_PHOTOS})
          <input type="file" accept="image/*" multiple disabled={!!working || photos.length >= MAX_PHOTOS} onChange={onFiles} />
        </label>
        <button type="button" disabled={!!working || photos.length === 0} onClick={() => void write()}>
          {hasText ? 'Replace text with an AI draft' : 'Write the listing with AI'}
        </button>
      </div>
      {working && <p className="muted" role="status">{working}</p>}
      {message && <p className={message.kind} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
    </div>
  );
}

export function PriceAdvice({ price, onUse }: { price: Price; onUse: (cents: number) => void }) {
  return (
    <section className="wide price-advice" aria-label="Price suggestion">
      <p className={price.rough ? 'banner' : undefined}>{price.explanation}</p>
      {price.suggestedStart !== null && (
        <>
          <p className="row">
            <span>
              Middle price <strong>{money(price.median!)}</strong>, range {money(price.low!)} to {money(price.high!)}
            </span>
            <button type="button" className="secondary" onClick={() => onUse(price.suggestedStart!)}>
              Start at {money(price.suggestedStart)}
            </button>
          </p>
          <table>
            <thead>
              <tr><th>Similar sold item</th><th>Condition</th><th>Sold</th><th>Price</th></tr>
            </thead>
            <tbody>
              {price.comparables.map((c) => (
                <tr key={c.id}>
                  <td>{c.title}</td>
                  <td>{c.condition}</td>
                  <td>{c.soldAt}</td>
                  <td>{money(c.finalPrice)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">These are demo sales made up for this project.</p>
        </>
      )}
    </section>
  );
}
