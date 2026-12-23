import { z } from 'zod';

export const DEV_JWT_SECRET = 'dev-only-secret-change-me';

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  INSTANCE_NAME: z.string().default('api-local'),
  LOG_LEVEL: z.enum(['silent', 'debug', 'info', 'warn', 'error']).default('info'),
  DATABASE_URL: z.string().default('postgres://auction:auction@postgres:5432/auction'),
  REDIS_URL: z.string().default('redis://redis:6379'),
  JWT_SECRET: z.string().min(16).default(DEV_JWT_SECRET),
  JWT_TTL_SECONDS: z.coerce.number().int().positive().default(12 * 60 * 60),
});

// Fails at startup with a clear message if a variable is wrong.
export const config = schema.parse(process.env);
