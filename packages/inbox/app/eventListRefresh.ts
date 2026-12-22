export interface EventListRefresh {
  schedule(delay: number, failed?: number): void;
  pinsChanged(): void;
  cancel(): void;
}

/** Share trailing list reads from stream events, and retry a pin refresh until a list answer lands. */
export function createEventListRefresh<T>(read: () => Promise<T | null>, afterPins: (next: T) => void): EventListRefresh {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pinsHeard = false;
  const schedule = (delay: number, failed = 0) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      const pins = pinsHeard;
      pinsHeard = false;
      void read().then((next) => {
        if (next !== null) {
          if (pins) afterPins(next);
          return;
        }
        pinsHeard ||= pins;
        if (timer === null) schedule(Math.min(30_000, 2_000 * 2 ** failed), failed + 1);
      });
    }, delay);
  };
  return {
    schedule,
    pinsChanged() {
      pinsHeard = true;
      schedule(60);
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
