import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { chooseProvider } from '../src/ai/index.js';
import { gemini } from '../src/ai/gemini.js';
import { groq } from '../src/ai/groq.js';
import { ollama } from '../src/ai/ollama.js';
import { AiError, type AiProvider } from '../src/ai/provider.js';
import { createApp } from '../src/app.js';
import { signToken, type Role } from '../src/auth.js';
import { pool } from '../src/db.js';
import { draftFromPhotos, draftSchema, MOCK_DRAFT } from '../src/listing/draft.js';
import { imageKind } from '../src/listing/photos.js';
import { median, suggestPrice, type SoldItem } from '../src/listing/price.js';
import { parseSoldItems } from '../src/listing/sold-items.js';

const app = createApp();
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const photo = { mime: 'image/png', base64: png.toString('base64') };
const good = JSON.stringify(MOCK_DRAFT);
const fast = { retryDelayMs: 1 };

/** A fake AI that gives the listed answers one after another. An Error in the list is thrown. */
function fakeAi(...answers: (string | Error)[]) {
  const prompts: string[] = [];
  const provider: AiProvider = {
    name: 'fake',
    model: 'fake',
    async complete({ prompt }) {
      prompts.push(prompt);
      const answer = answers[prompts.length - 1] ?? answers.at(-1)!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  return { provider, prompts };
}

describe('AI answers are not trusted', () => {
  it('returns a good answer', async () => {
    const { provider, prompts } = fakeAi(good);
    expect(await draftFromPhotos(provider, [photo], fast)).toEqual(MOCK_DRAFT);
    expect(prompts).toHaveLength(1);
  });

  it.each([
    ['text that is not JSON', 'Sure! Here is your listing.', 'not valid JSON'],
    ['an unknown category', JSON.stringify({ ...MOCK_DRAFT, category: 'Cars' }), 'category'],
    ['a missing title', JSON.stringify({ ...MOCK_DRAFT, title: undefined }), 'title'],
    ['a price in the text', JSON.stringify({ ...MOCK_DRAFT, description: 'A lovely camera, worth $900 to anyone.' }), 'price'],
  ])('rejects %s and asks again with the reason', async (_name, bad, reason) => {
    const { provider, prompts } = fakeAi(bad, good);
    expect(await draftFromPhotos(provider, [photo], fast)).toEqual(MOCK_DRAFT);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(reason);
  });

  it('gives up after three bad answers', async () => {
    const { provider, prompts } = fakeAi('nonsense');
    await expect(draftFromPhotos(provider, [photo], fast)).rejects.toThrow(AiError);
    expect(prompts).toHaveLength(3);
  });

  it('tries again when the AI is busy, but not when the key is wrong', async () => {
    const busy = fakeAi(new AiError('HTTP 429', true), good);
    expect(await draftFromPhotos(busy.provider, [photo], fast)).toEqual(MOCK_DRAFT);
    const wrongKey = fakeAi(new AiError('HTTP 403', false), good);
    await expect(draftFromPhotos(wrongKey.provider, [photo], fast)).rejects.toThrow('403');
    expect(wrongKey.prompts).toHaveLength(1);
  });

  it('stops waiting for an AI that never answers', async () => {
    const stuck: AiProvider = {
      name: 'stuck', model: '-',
      complete: (_r, signal) => new Promise((_ok, fail) => signal.addEventListener('abort', () => fail(signal.reason))),
    };
    const started = Date.now();
    await expect(draftFromPhotos(stuck, [photo], { attemptMs: 30, totalMs: 80, retryDelayMs: 1 })).rejects.toThrow(AiError);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('ignores a price field that nobody asked for', () => {
    expect(draftSchema.parse({ ...MOCK_DRAFT, startingPrice: 1 })).toEqual(MOCK_DRAFT);
  });
});

describe('AI providers', () => {
  afterEach(() => vi.unstubAllGlobals());
  const request_ = { system: 's', prompt: 'p', images: Array(5).fill(photo), schema: {} };
  const signal = AbortSignal.timeout(5000);
  const reply = (body: object, status = 200) => {
    const fetchMock = vi.fn(async (_url: string, _init: any) => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('gemini: key only in a header, all photos sent, thoughts left out', async () => {
    const f = reply({ candidates: [{ content: { parts: [{ text: 'hmm', thought: true }, { text: '{"a":1}' }] } }] });
    expect(await gemini('KEY', 'm').complete(request_, signal)).toBe('{"a":1}');
    const [url, init] = f.mock.calls[0]!;
    expect(url).not.toContain('KEY');
    expect(init.headers['x-goog-api-key']).toBe('KEY');
    expect(JSON.parse(init.body).contents[0].parts).toHaveLength(6);
  });

  it('gemini: uses the other model when the first one is busy', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return urls.length === 1
        ? new Response('busy', { status: 503 })
        : new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: good }] } }] }));
    });
    expect(await draftFromPhotos(gemini('K', 'first', 'second'), [photo], fast)).toEqual(MOCK_DRAFT);
    expect(urls.map((u) => /models\/(\w+)/.exec(u)![1])).toEqual(['first', 'second']);
  });

  it('groq: at most three photos', async () => {
    const f = reply({ choices: [{ message: { content: '{}' } }] });
    expect(await groq('KEY', 'm').complete(request_, signal)).toBe('{}');
    expect(JSON.parse(f.mock.calls[0]![1].body).messages[1].content).toHaveLength(4);
  });

  it('ollama: photos and answer format', async () => {
    const f = reply({ message: { content: '{}' } });
    expect(await ollama('http://x/', 'm').complete(request_, signal)).toBe('{}');
    expect(f.mock.calls[0]![0]).toBe('http://x/api/chat');
    expect(JSON.parse(f.mock.calls[0]![1].body).messages[1].images).toHaveLength(5);
  });

  it('marks which errors are worth another try', async () => {
    reply({ error: 'x' }, 429);
    await expect(gemini('K', 'm').complete(request_, signal)).rejects.toMatchObject({ retry: true });
    reply({ error: 'x' }, 403);
    await expect(gemini('K', 'm').complete(request_, signal)).rejects.toMatchObject({ retry: false });
    reply({ candidates: [] });
    await expect(gemini('K', 'm').complete(request_, signal)).rejects.toMatchObject({ retry: true });
  });

  it('uses the mock when there is no key', () => {
    const c = { AI_PROVIDER: 'gemini' as const, GEMINI_API_KEY: '', GEMINI_MODEL: 'm', GEMINI_FALLBACK_MODEL: 'm2', GROQ_API_KEY: '', GROQ_MODEL: 'm', OLLAMA_URL: 'http://x', OLLAMA_MODEL: 'm' };
    expect(chooseProvider(c)).toBeNull();
    expect(chooseProvider({ ...c, GEMINI_API_KEY: 'k' })?.name).toBe('gemini');
    expect(chooseProvider({ ...c, AI_PROVIDER: 'groq' })).toBeNull();
    expect(chooseProvider({ ...c, AI_PROVIDER: 'ollama' })?.name).toBe('ollama');
    expect(chooseProvider({ ...c, AI_PROVIDER: 'mock', GEMINI_API_KEY: 'k' })).toBeNull();
  });
});

describe('price suggestion', () => {
  let id = 0;
  const sold = (title: string, usd: number, more: Partial<SoldItem> = {}): SoldItem => ({
    id: ++id, title, category: 'Watches', condition: 'Good', brand: null, finalPrice: usd * 100, soldAt: '2026-01-01', ...more,
  });
  const watches = [320, 350, 400, 420, 500].map((usd) => sold('Gold pocket watch', usd));
  const ask = { title: 'Gold pocket watch', category: 'Watches', condition: 'Good' };

  it('uses the middle price and starts at 60% of it', () => {
    expect(suggestPrice(ask, watches)).toMatchObject({ basis: 'same_condition', median: 40000, low: 32000, high: 50000, suggestedStart: 24000 });
  });

  it('ignores other categories, other conditions and unrelated items', () => {
    const noise = [
      sold('Gold pocket watch', 9000, { category: 'Other' }),
      sold('Gold pocket watch', 9000, { condition: 'New' }),
      sold('Digital sports timer', 9000),
    ];
    expect(suggestPrice(ask, [...watches, ...noise]).comparables).toHaveLength(5);
  });

  it('uses other conditions if there are too few in the same one, and says so', () => {
    const result = suggestPrice({ ...ask, condition: 'Poor' }, watches);
    expect(result.basis).toBe('any_condition');
    expect(result.explanation).toContain('too few');
  });

  it('suggests nothing without fair comparisons', () => {
    for (const items of [[], watches.slice(0, 2), [1, 2, 3, 4].map((n) => sold('Digital sports timer', n))]) {
      expect(suggestPrice(ask, items)).toMatchObject({ basis: 'none', suggestedStart: null, median: null });
    }
  });

  it('says when the prices are too far apart to trust', () => {
    const guitars = [165, 170, 780, 1825].map((p) => sold('Electric guitar', p));
    const result = suggestPrice({ ...ask, title: 'Electric guitar' }, guitars);
    expect(result).toMatchObject({ rough: true });
    expect(result.explanation).toContain('rough guide');
    expect(suggestPrice(ask, watches).rough).toBe(false);
  });

  it('prefers the same model over the same brand', () => {
    const omega = (title: string, usd: number) => sold(title, usd, { brand: 'Omega' });
    const items = [
      ...[1000, 1100, 1200].map((p) => omega('Omega Seamaster automatic watch', p)),
      ...[4000, 4100, 4200].map((p) => omega('Omega Speedmaster chronograph', p)),
    ];
    expect(suggestPrice({ title: 'Omega Seamaster automatic watch', category: 'Watches', condition: 'Good', brand: 'Omega' }, items).median).toBe(110000);
  });

  it('finds the middle of an even number of prices', () => expect(median([400, 100, 200, 300])).toBe(250));
});

describe('sold items file', () => {
  it('is loaded once, with about 300 rows', async () => {
    const { rows } = await pool.query('SELECT count(*) FROM sold_items');
    expect(Number(rows[0].count)).toBe(300);
  });
  it('names the broken line', () => expect(() => parseSoldItems('head\nA,Cameras,Good,,abc,2026-01-01')).toThrow('line 2'));
});

describe('listing API', () => {
  const tokens = {} as Record<Role, string>;
  beforeAll(async () => {
    const { rows } = await pool.query(`SELECT DISTINCT ON (role) id, role FROM users WHERE email LIKE '%@demo.com' ORDER BY role, email`);
    for (const user of rows) tokens[user.role as Role] = signToken(user);
  });
  const post = (path: string, body: object, role: Role = 'seller') =>
    request(app).post(`/api${path}`).set('Authorization', `Bearer ${tokens[role]}`).send(body);
  const upload = (data: Buffer, type = 'image/png') =>
    request(app).post('/api/photos').set('Authorization', `Bearer ${tokens.seller}`).set('Content-Type', type).send(data);

  it('stores a photo and shows it to anyone', async () => {
    const res = await upload(png);
    expect(res.status).toBe(201);
    const shown = await request(app).get(`/api/photos/${res.body.photo}`);
    expect(shown.status).toBe(200);
    expect(shown.headers['content-type']).toBe('image/png');
    expect(shown.body.equals(png)).toBe(true);
  });

  it('refuses files that only pretend to be photos', async () => {
    expect((await upload(Buffer.from('<script>alert(1)</script>'))).body.error.code).toBe('not_a_photo');
    expect((await upload(png, 'text/html')).status).toBe(400);
    expect((await upload(Buffer.alloc(6 * 1024 * 1024))).status).toBe(413);
    expect(imageKind(Buffer.alloc(3))).toBeNull();
  });

  it('never serves files outside the photo folder', async () => {
    for (const name of ['..%2F..%2Fpackage.json', 'package.json', `${randomUUID()}.png`]) {
      expect((await request(app).get(`/api/photos/${name}`)).status).toBe(404);
    }
  });

  it('gives a marked example draft without a key, and only to sellers', async () => {
    const { photo: name } = (await upload(png)).body;
    const res = await post('/listing/draft', { photos: [name] });
    expect(res.body).toEqual({ source: 'mock', draft: MOCK_DRAFT });
    expect((await post('/listing/draft', { photos: [name] }, 'bidder')).status).toBe(403);
    expect((await post('/listing/draft', { photos: [] })).status).toBe(400);
    expect((await post('/listing/draft', { photos: Array(6).fill(name) })).status).toBe(400);
    expect((await post('/listing/draft', { photos: [`${randomUUID()}.jpg`] })).body.error.code).toBe('photo_missing');
  });

  it('suggests a price from the sold items', async () => {
    const res = await post('/listing/price', { title: MOCK_DRAFT.title, category: 'Cameras', condition: 'Good', brand: 'Canon' });
    expect(res.status).toBe(200);
    expect(res.body.comparables.length).toBeGreaterThanOrEqual(3);
    expect(res.body.comparables.every((c: SoldItem) => c.title.includes('Canon AE-1'))).toBe(true);
    expect(res.body.suggestedStart).toBeLessThan(res.body.median);
  });

  it('saves photos with the auction', async () => {
    const { photo: name } = (await upload(png)).body;
    const body = { title: 'With photo', category: 'Other', condition: 'Good', startingPrice: 1000, durationSeconds: 60 };
    expect((await post('/auctions', { ...body, photos: [name] })).body.auction.photos).toEqual([name]);
    expect((await post('/auctions', { ...body, photos: ['../../etc/passwd'] })).status).toBe(400);
  });
});

afterAll(() => pool.end());
