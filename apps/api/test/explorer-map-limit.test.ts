import { describe, expect, it } from 'vitest';
import { mapLimit } from '../src/modules/explorer/explorer.service.js';

/** A promise with its resolve / reject exposed, so a test decides when a read finishes. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('mapLimit (explorer reads, S5-03 security L-2)', () => {
  it('keeps the order of the results and runs at most `limit` tasks at a time', async () => {
    let running = 0;
    let most = 0;
    const tasks = [30, 5, 20, 1, 10].map((ms, i) => async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, ms));
      running -= 1;
      return i;
    });
    expect(await mapLimit(tasks, 2)).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(2);
  });

  it('starts no new read after the first failure and settles only when the running ones have finished', async () => {
    const slow = deferred<string>();
    const started: number[] = [];
    let slowFinished = false;
    const tasks = [
      async () => {
        started.push(0);
        await tick();
        throw new Error('first');
      },
      async () => {
        started.push(1);
        const v = await slow.promise;
        slowFinished = true;
        return v;
      },
      ...[2, 3, 4].map((i) => async () => {
        started.push(i);
        return String(i);
      }),
    ];
    let settled = false;
    const call = mapLimit(tasks, 2).finally(() => {
      settled = true;
    });
    // The first task has failed, the slow one still runs: the call must not have settled yet.
    for (let i = 0; i < 5; i += 1) await tick();
    expect(settled).toBe(false);
    expect(started).toEqual([0, 1]);
    slow.resolve('late');
    await expect(call).rejects.toThrow('first');
    // The slow read finished before the call settled; tasks 2..4 never started.
    expect(slowFinished).toBe(true);
    expect(started).toEqual([0, 1]);
  });

  it('rethrows the first error, not a later one', async () => {
    const second = deferred<never>();
    const tasks = [
      async () => {
        await tick();
        throw new Error('first');
      },
      async () => second.promise,
    ];
    const call = mapLimit(tasks, 2);
    for (let i = 0; i < 3; i += 1) await tick();
    second.reject(new Error('second'));
    await expect(call).rejects.toThrow('first');
  });

  it('returns an empty list for no tasks', async () => {
    expect(await mapLimit([], 2)).toEqual([]);
  });

  it('throws a RangeError for a limit below 1 or not whole, and starts no task (L4)', async () => {
    let started = 0;
    const tasks = [
      async () => {
        started += 1;
        return 1;
      },
    ];
    for (const limit of [0, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(mapLimit(tasks, limit), String(limit)).rejects.toBeInstanceOf(RangeError);
    }
    await expect(mapLimit([], 0)).rejects.toBeInstanceOf(RangeError);
    expect(started).toBe(0);
  });
});
