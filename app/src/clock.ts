// Keeps this screen in step with the server, even when the device clock is wrong.

/** One question and answer: asked at t0, answered at t1 (device time), server said `server`. */
export type Sample = { offset: number; roundTrip: number };

export function toSample(t0: number, t1: number, server: number): Sample {
  // We assume the server answered halfway between asking and hearing back.
  return { offset: server - (t0 + t1) / 2, roundTrip: t1 - t0 };
}

/** The fastest reply had the least room for error, so it is the one we trust. */
export function bestOffset(samples: Sample[]): number | null {
  if (!samples.length) return null;
  return samples.reduce((best, s) => (s.roundTrip < best.roundTrip ? s : best)).offset;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const days = Math.floor(total / 86400);
  const two = (n: number) => String(n).padStart(2, '0');
  const time = `${two(Math.floor((total % 86400) / 3600))}:${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`;
  return days ? `${days}d ${time}` : time;
}

const SHIFT_KEY = 'clockOffset';
const KEEP = 8;

/** Dev setting: pretend this device's clock is wrong by this many milliseconds. */
export function getClockShift(): number {
  return Number(sessionStorage.getItem(SHIFT_KEY)) || 0;
}

export function setClockShift(ms: number): void {
  sessionStorage.setItem(SHIFT_KEY, String(ms));
  resync();
}

// ?clockOffset=120000 in the address does the same. It is kept while you move between screens.
if (typeof location !== 'undefined') {
  const fromUrl = new URLSearchParams(location.search).get(SHIFT_KEY);
  if (fromUrl !== null && Number.isFinite(Number(fromUrl))) sessionStorage.setItem(SHIFT_KEY, fromUrl);
}

/** What this device believes the time is. The only place in the app that reads the device clock. */
export const deviceNow = () => Date.now() + getClockShift();

let samples: Sample[] = [];
let ask: (() => Promise<number>) | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let clockVsTimer = 0;

export const clockOffset = () => bestOffset(samples);
export const bestRoundTrip = () => (samples.length ? Math.min(...samples.map((s) => s.roundTrip)) : null);

/** The server's time right now, or null until the first answer arrives. */
export function serverNow(): number | null {
  // The page timer always runs evenly. If the device clock moved against it, someone changed the clock.
  const drift = deviceNow() - performance.now();
  if (samples.length && Math.abs(drift - clockVsTimer) > 250) resync();
  const offset = clockOffset();
  return offset === null ? null : deviceNow() + offset;
}

async function takeSample(): Promise<void> {
  if (!ask) return;
  const askedWith = ask;
  const drift = deviceNow() - performance.now();
  const t0 = deviceNow();
  try {
    const server = await askedWith();
    const t1 = deviceNow();
    // Throw the answer away if the clock was changed while we waited.
    if (ask === askedWith && Math.abs(t1 - performance.now() - drift) < 50) {
      clockVsTimer = drift;
      samples = [...samples, toSample(t0, t1, server)].slice(-KEEP);
    }
  } catch {
    // No answer in time. The next round tries again.
  }
}

function schedule(): void {
  clearTimeout(timer);
  // Five quick questions first, then one every 5 seconds.
  timer = setTimeout(async () => {
    await takeSample();
    if (ask) schedule();
  }, samples.length < 5 ? 100 : 5000);
}

export function resync(): void {
  samples = [];
  if (ask) schedule();
}

export function startSync(askServer: () => Promise<number>): void {
  ask = askServer;
  // Old answers stay in use after a reconnect, so the countdown never disappears.
  schedule();
}

export function stopSync(): void {
  ask = null;
  clearTimeout(timer);
}
