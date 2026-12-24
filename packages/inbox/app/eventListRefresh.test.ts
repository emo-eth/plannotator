import { expect, jest, test } from 'bun:test';
import { createEventListRefresh } from './eventListRefresh';

test('a pin change survives a failed list read and runs after the retry lands', async () => {
  jest.useFakeTimers();
  const reads: ((next: number | null) => void)[] = [];
  const pinReads: number[] = [];
  const refresh = createEventListRefresh(() => new Promise<number | null>((resolve) => reads.push(resolve)), (next) => pinReads.push(next));
  try {
    refresh.pinsChanged();
    jest.advanceTimersByTime(60);
    expect(reads).toHaveLength(1);
    reads[0]!(null);
    await Promise.resolve();
    jest.advanceTimersByTime(2_000);
    expect(reads).toHaveLength(2);
    reads[1]!(42);
    await Promise.resolve();
    expect(pinReads).toEqual([42]);
  } finally {
    refresh.cancel();
    jest.useRealTimers();
  }
});

test('ordinary event reads do not use the pin follow-up', async () => {
  jest.useFakeTimers();
  const reads: ((next: number | null) => void)[] = [];
  const pinReads: number[] = [];
  const refresh = createEventListRefresh(() => new Promise<number | null>((resolve) => reads.push(resolve)), (next) => pinReads.push(next));
  try {
    refresh.schedule(80);
    jest.advanceTimersByTime(80);
    reads[0]!(7);
    await Promise.resolve();
    expect(pinReads).toEqual([]);
    expect(reads).toHaveLength(1);
  } finally {
    refresh.cancel();
    jest.useRealTimers();
  }
});
