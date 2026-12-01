import { describe, expect, it } from 'vitest';

import { ConcurrencyLimiter } from '../src/utils/concurrency-limiter.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('ConcurrencyLimiter', () => {
  it('runs tasks in parallel up to the limit and queues the rest', async () => {
    const limiter = new ConcurrencyLimiter(2);
    let active = 0;
    let maxActive = 0;

    const tasks = Array.from({ length: 6 }, () => async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(20);
      active -= 1;
    });

    await Promise.all(tasks.map((task) => limiter.run(task)));

    expect(maxActive).toBeLessThanOrEqual(2);
    expect(maxActive).toBe(2);
  });
});
