import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { requireAuth, requireRole, signToken } from '../src/auth.js';
import { pool } from '../src/db.js';
import { errorHandler } from '../src/errors.js';
import { migrate } from '../src/migrate.js';
import { redis } from '../src/redis.js';
import { DEMO_PASSWORD, seed } from '../src/seed.js';

const app = createApp();
const login = (email: string, password = DEMO_PASSWORD) =>
  request(app).post('/api/auth/login').send({ email, password });

beforeAll(async () => {
  await redis.connect();
  await migrate(pool);
  await seed(pool);
});
afterAll(async () => {
  await Promise.all([pool.end(), redis.close()]);
});

describe('database setup', () => {
  it('does nothing when run a second time', async () => {
    const before = await pool.query('SELECT count(*) AS n FROM auctions');
    expect(await migrate(pool)).toEqual([]);
    expect(await seed(pool)).toBe(false);
    const after = await pool.query('SELECT count(*) AS n FROM auctions');
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect(after.rows[0].n).toBeGreaterThan(0);
  });

  it('reads money as numbers in cents', async () => {
    const { rows } = await pool.query(
      `SELECT starting_price FROM auctions a JOIN items i ON i.id = a.item_id WHERE i.title LIKE 'Canon%'`,
    );
    expect(rows[0].starting_price).toBe(10000);
  });

  it('rejects the same bid_id twice', async () => {
    const insert = `INSERT INTO bids (bid_id, auction_id, bidder_id, amount)
      SELECT '11111111-1111-4111-8111-111111111111', a.id, u.id, 10000
      FROM auctions a, users u WHERE u.email = 'bidder@demo.com' LIMIT 1`;
    await pool.query(insert);
    await expect(pool.query(insert)).rejects.toMatchObject({ code: '23505' });
  });
});

describe('health', () => {
  it('reports the instance and its dependencies', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', instance: 'api-test', postgres: true, redis: true });
  });
});

describe('login', () => {
  it.each(['seller', 'bidder', 'admin'])('works for the demo %s', async (role) => {
    const res = await login(`${role}@demo.com`);
    expect(res.status).toBe(200);
    expect(res.body.user.role).toBe(role);
    expect(res.body.user).not.toHaveProperty('password_hash');

    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${res.body.token}`);
    expect(me.body.user).toEqual(res.body.user);
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    const wrong = await login('bidder@demo.com', 'nope');
    const unknown = await login('nobody@demo.com', 'nope');
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(wrong.body);
  });

  it('answers 400 to bad input and broken JSON', async () => {
    expect((await login('not-an-email')).status).toBe(400);
    const broken = await request(app).post('/api/auth/login').type('json').send('{oops');
    expect(broken.status).toBe(400);
  });
});

describe('access control', () => {
  const id = '22222222-2222-4222-8222-222222222222';
  const guarded = express()
    .get('/admin', requireAuth, requireRole('admin'), (_req, res) => void res.json({ ok: true }))
    .use(errorHandler);
  const call = (token?: string) => {
    const req = request(guarded).get('/admin');
    return token ? req.set('Authorization', `Bearer ${token}`) : req;
  };

  it('allows only the right role', async () => {
    expect((await call(signToken({ id, role: 'admin' }))).status).toBe(200);
    expect((await call(signToken({ id, role: 'bidder' }))).status).toBe(403);
  });

  it('rejects missing, forged and expired tokens', async () => {
    const forged = jwt.sign({ role: 'admin' }, 'some-other-secret-value', { subject: id });
    const expired = jwt.sign({ role: 'admin' }, process.env.JWT_SECRET!, { subject: id, expiresIn: -1 });
    for (const token of [undefined, forged, expired]) expect((await call(token)).status).toBe(401);
  });
});
