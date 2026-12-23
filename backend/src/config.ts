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

  // Without a key for the chosen provider, the app uses a mock and still works.
  AI_PROVIDER: z.enum(['gemini', 'groq', 'ollama', 'mock']).default('gemini'),
  GEMINI_API_KEY: z.string().trim().default(''),
  GEMINI_MODEL: z.string().default('gemini-flash-lite-latest'),
  GEMINI_FALLBACK_MODEL: z.string().default('gemini-flash-latest'),
  GROQ_API_KEY: z.string().trim().default(''),
  GROQ_MODEL: z.string().default('qwen/qwen3.8-27b'),
  OLLAMA_URL: z.url().default('http://host.docker.internal:11434'),
  OLLAMA_MODEL: z.string().default('gemma3'),
  // The auctioneer speaks about bids at most once per GAP in each room. After the timeout it uses a ready-made line.
  AUCTIONEER_GAP_SECONDS: z.coerce.number().positive().default(4),
  AUCTIONEER_AI_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
  AUCTIONEER_AI_PER_MINUTE: z.coerce.number().int().nonnegative().default(10),
  // Auctions with new bids are checked for fraud in the background, at most this often.
  FRAUD_CHECK_SECONDS: z.coerce.number().positive().default(5),
  UPLOAD_DIR: z.string().default('uploads'),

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
