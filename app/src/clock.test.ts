import { describe, expect, it } from 'vitest';
import { bestOffset, formatCountdown, toSample } from './clock';

describe('clock sync', () => {
  it('finds that a clock is 120 seconds fast', () => {
    // Asked at 10:02:00.0 and heard back at 10:02:00.2 (device); the server said 10:00:00.1.
    const device = Date.UTC(2026, 0, 1, 10, 2, 0);
    const server = Date.UTC(2026, 0, 1, 10, 0, 0) + 100;
    expect(toSample(device, device + 200, server)).toEqual({ offset: -120_000, roundTrip: 200 });
  });

  it('gives the same server time to a right, a fast and a slow clock', () => {
    const now = 1_800_000_000_000;
    for (const shift of [0, 120_000, -3_600_000]) {
      const sample = toSample(now + shift, now + shift + 40, now + 20);
      expect(now + shift + sample.offset).toBe(now);
    }
  });

  it('trusts the fastest reply', () => {
    expect(bestOffset([{ offset: 900, roundTrip: 2000 }, { offset: 10, roundTrip: 20 }, { offset: 300, roundTrip: 700 }])).toBe(10);
    expect(bestOffset([])).toBeNull();
  });

  it('formats the countdown', () => {
    expect([0, -5000, 1, 59_000, 61_000, 90_061_000].map(formatCountdown)).toEqual([
      '00:00:00', '00:00:00', '00:00:01', '00:00:59', '00:01:01', '1d 01:01:01',
    ]);
  });
});
