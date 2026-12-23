import bcrypt from 'bcryptjs';
import { Router, type RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from './config.js';
import { pool } from './db.js';
import { AppError } from './errors.js';
import { rememberDevice } from './fraud/devices.js';

const roleSchema = z.enum(['seller', 'bidder', 'admin']);
export type Role = z.infer<typeof roleSchema>;

const tokenSchema = z.object({ sub: z.uuid(), role: roleSchema });

declare global {
  namespace Express {
    interface Request {
      user?: { id: string; role: Role };
    }
  }
}

export function signToken(user: { id: string; role: Role }): string {
  return jwt.sign({ role: user.role }, config.JWT_SECRET, {
    subject: user.id,
    expiresIn: config.JWT_TTL_SECONDS,
    algorithm: 'HS256',
  });
}

export function verifyToken(token: string): { id: string; role: Role } {
  try {
    const payload = tokenSchema.parse(jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] }));
    return { id: payload.sub, role: payload.role };
  } catch {
    throw new AppError(401, 'unauthorized', 'Please log in again');
  }
}

/** Only proves who the caller is. Anything that depends on status (suspended) must check the DB. */
export const requireAuth: RequestHandler = (req, _res, next) => {
  const [scheme, token] = (req.headers.authorization ?? '').split(' ');
  if (scheme !== 'Bearer' || !token) throw new AppError(401, 'unauthorized', 'Please log in');
  req.user = verifyToken(token);
  next();
};

/** Use after requireAuth. */
export const requireRole =
  (...roles: Role[]): RequestHandler =>
  (req, _res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      throw new AppError(403, 'forbidden', 'Your account cannot do this');
    }
    next();
  };

const loginSchema = z.object({ email: z.email(), password: z.string().min(1) });

export const authRouter = Router();

authRouter.post('/login', async (req, res) => {
  const { email, password } = loginSchema.parse(req.body);
  const { rows } = await pool.query(
    'SELECT id, email, name, role, status, password_hash FROM users WHERE email = $1',
    [email.toLowerCase()],
  );
  const row = rows[0];
  // Same message for both cases, so nobody can probe which emails exist.
  if (!row || !(await bcrypt.compare(password, row.password_hash))) {
    throw new AppError(401, 'bad_credentials', 'Wrong email or password');
  }
  const { password_hash: _hidden, ...user } = row;
  await rememberDevice(user.id, req);
  res.json({ token: signToken(user), user });
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, email, name, role, status FROM users WHERE id = $1',
    [req.user!.id],
  );
  if (!rows[0]) throw new AppError(401, 'unauthorized', 'Please log in again');
  await rememberDevice(req.user!.id, req);
  res.json({ user: rows[0] });
});
