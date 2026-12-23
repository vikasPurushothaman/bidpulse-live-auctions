import { parseArgs } from 'node:util';

/** Reads "--name value" options, using the defaults for anything not given. Unknown names are an error. */
export function readArgs<T extends Record<string, string>>(defaults: T): T {
  const options = Object.fromEntries(
    Object.entries(defaults).map(([name, value]) => [name, { type: 'string' as const, default: value }]),
  );
  return parseArgs({ options }).values as T;
}

export function toNumber(name: string, text: string, min: number, max: number): number {
  const n = Number(text);
  if (text.trim() === '' || !Number.isFinite(n) || n < min || n > max) {
    throw new Error(`--${name} must be a number from ${min} to ${max}, not "${text}"`);
  }
  return n;
}

export type Range = { min: number; max: number };

/** "200-2000" becomes { min: 200, max: 2000 }. A single number is also fine. */
export function toRange(name: string, text: string): Range {
  const match = /^(\d+)(?:-(\d+))?$/.exec(text.trim());
  const min = Number(match?.[1]);
  const max = Number(match?.[2] ?? match?.[1]);
  if (!match || max < min) throw new Error(`--${name} must look like 200-2000, not "${text}"`);
  return { min, max };
}

export const pick = (range: Range) => range.min + Math.random() * (range.max - range.min);
export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, Math.max(0, ms)));
