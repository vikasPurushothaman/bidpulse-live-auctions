import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { logger } from '../logger.js';
import { AiError, type AiProvider, type AiRequest } from './provider.js';

export type GenerateOptions = { attempts?: number; attemptMs?: number; totalMs?: number; retryDelayMs?: number };

/**
 * Asks the AI for JSON and only returns it if it matches the Zod schema.
 * A bad answer is sent back with the reasons. Throws AiError when no attempt worked, so the caller must have a fallback.
 */
export async function generateJson<T extends z.ZodType>(
  provider: AiProvider,
  schema: T,
  request: Omit<AiRequest, 'schema' | 'attempt'>,
  { attempts = 3, attemptMs = 20_000, totalMs = 50_000, retryDelayMs = 1000 }: GenerateOptions = {},
): Promise<z.output<T>> {
  const jsonSchema = z.toJSONSchema(schema, { io: 'input' });
  const total = AbortSignal.timeout(totalMs);
  let prompt = request.prompt;
  let problem = '';

  for (let attempt = 1; attempt <= attempts && !total.aborted; attempt++) {
    try {
      const signal = AbortSignal.any([total, AbortSignal.timeout(attemptMs)]);
      const text = await provider.complete({ ...request, prompt, schema: jsonSchema, attempt }, signal);
      const result = check(schema, text);
      if (result.ok) return result.data;
      problem = result.problem;
      prompt = `${request.prompt}\n\nYour last answer was rejected: ${problem}\nAnswer again and fix this.`;
      logger.warn({ provider: provider.name, attempt, problem }, 'AI answer rejected');
    } catch (err) {
      problem = (err as Error).message;
      logger.warn({ provider: provider.name, attempt, problem }, 'AI request failed');
      if (err instanceof AiError && !err.retry) break;
      if (attempt < attempts) await sleep(retryDelayMs * attempt);
    }
  }
  throw new AiError(`No usable AI answer: ${problem}`, false);
}

function check<T extends z.ZodType>(schema: T, text: string): { ok: true; data: z.output<T> } | { ok: false; problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return { ok: false, problem: 'it was not valid JSON' };
  }
  const result = schema.safeParse(value);
  if (result.success) return { ok: true, data: result.data };
  const problem = result.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'answer'}: ${i.message}`).join('; ');
  return { ok: false, problem };
}
