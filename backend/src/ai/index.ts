import { config } from '../config.js';
import { logger } from '../logger.js';
import { gemini } from './gemini.js';
import { groq } from './groq.js';
import { ollama } from './ollama.js';
import type { AiProvider } from './provider.js';

type AiConfig = Pick<
  typeof config,
  'AI_PROVIDER' | 'GEMINI_API_KEY' | 'GEMINI_MODEL' | 'GEMINI_FALLBACK_MODEL' | 'GROQ_API_KEY' | 'GROQ_MODEL' | 'OLLAMA_URL' | 'OLLAMA_MODEL'
>;

/** Returns null for mock mode. That is also the result when the chosen provider has no key. */
export function chooseProvider(c: AiConfig): AiProvider | null {
  if (c.AI_PROVIDER === 'gemini' && c.GEMINI_API_KEY) return gemini(c.GEMINI_API_KEY, c.GEMINI_MODEL, c.GEMINI_FALLBACK_MODEL);
  if (c.AI_PROVIDER === 'groq' && c.GROQ_API_KEY) return groq(c.GROQ_API_KEY, c.GROQ_MODEL);
  if (c.AI_PROVIDER === 'ollama') return ollama(c.OLLAMA_URL, c.OLLAMA_MODEL);
  return null;
}

export const aiProvider = chooseProvider(config);
logger.info({ provider: aiProvider?.name ?? 'mock', model: aiProvider?.model }, 'AI provider');
