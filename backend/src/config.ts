import { z } from 'zod';
import { parseIncrements } from './bidding/rules.js';

export const DEV_JWT_SECRET = 'dev-only-secret-change-me';

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  INSTANCE_NAME: z.string().default('api-local'),
  LOG_LEVEL: z.enum(['silent', 'debug', 'info', 'warn', 'error']).default('info'),
  DATABASE_URL: z.string().default('postgres://auction:auction@postgres:5432/auction'),
  REDIS_URL: z.string().default('redis://redis:6379'),
  JWT_SECRET: z.string().min(16).default(DEV_JWT_SECRET),
  JWT_TTL_SECONDS: z.coerce.number().int().positive().default(12 * 60 * 60),

  // Bid steps in dollars, "price from:step".
  BID_INCREMENTS: z.string().default('0:50,1000:100,5000:250,20000:500').transform(parseIncrements),
  // Anti-sniping: a bid with less than WINDOW left moves the end to now + EXTEND.
  SNIPE_WINDOW_SECONDS: z.coerce.number().int().nonnegative().default(30),
  SNIPE_EXTEND_SECONDS: z.coerce.number().int().positive().default(30),
  // An auction can never run longer than this past its planned end.
  SNIPE_MAX_EXTRA_SECONDS: z.coerce.number().int().nonnegative().default(300),
});

// Fails at startup with a clear message if a variable is wrong.
export const config = schema.parse(process.env);
