import { useEffect, type Dispatch, type SetStateAction } from 'react';
import type { InboxListSection } from '@plannotator/core/inbox-types';
import { nextActivityChange, regroupActivity } from '../held';

export function useActivityClock(shown: InboxListSection[] | null, open: string | null, setShown: Dispatch<SetStateAction<InboxListSection[] | null>>) {
  useEffect(() => {
    if (!shown) return;
    const now = Date.now();
    const at = nextActivityChange(shown, open, now);
    if (!Number.isFinite(at)) return;
    const timer = setTimeout(() => {
      setShown((current) => current === shown ? regroupActivity(shown, open, Date.now()) : current);
    }, Math.max(0, at - now));
    return () => clearTimeout(timer);
  }, [shown, open, setShown]);
}
