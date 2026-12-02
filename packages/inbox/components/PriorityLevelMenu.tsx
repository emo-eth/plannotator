/**
 * Priority levels in a menu (GRO-244): the thread's level (P0 Urgent to P3 Low) and its place among the threads in
 * Priority. One item in the row's menu and the thread's ⋯ ("Priority level", with the level on the right), which swaps
 * the menu in place for the levels and Move up and Move down, as Snooze swaps in its times. Only where the thread's
 * Inbox keeps levels (linked mark `priority-levels`). It makes no request: the host writes what the person picked.
 */
import { useLayoutEffect, useRef } from 'react';
import { Menu } from '@base-ui/react/menu';
import { INBOX_PRIORITY_LEVELS, type InboxPriorityLevel } from '@plannotator/core/inbox-types';
import { focusAfterSwap } from '@plannotator/ui/components/inbox-thread/SnoozeMenu';
import { Icon } from '../icons';
import type { PriorityLevelsFor } from '../priority';

/** The thread's Priority level, small: "P1" (a prioritized row in the list, the menu's item). */
export function PriorityLevelChip({ level }: { level: InboxPriorityLevel }) {
  const words = INBOX_PRIORITY_LEVELS[level]!;
  return (
    <span className="ib-plevel" data-priority-level={level} title={`Priority ${words.short} · ${words.name}`}>
      {words.short}
    </span>
  );
}

/** The menu's item that swaps the levels in: "Priority level", the thread's level on the right. */
export function PriorityLevelItem({ shown, onOpen }: { shown: PriorityLevelsFor; onOpen: () => void }) {
  return (
    <Menu.Item className="ib-pmi" label="Priority level" closeOnClick={false} onClick={onOpen} data-priority-level-item="">
      <Icon name="sortList" size={15} />
      Priority level
      <span className="ib-zsub">
        {shown.level !== null && <PriorityLevelChip level={shown.level} />}
        <Icon name="chevR" size={13} />
      </span>
    </Menu.Item>
  );
}

/** The swapped-in levels: `‹ Priority level`, P0 to P3 (the thread's checked), then Move up and Move down while it is in Priority. */
export function PriorityLevels({ shown, onBack, onLevel, onMove }: { shown: PriorityLevelsFor; onBack: () => void; onLevel: (level: InboxPriorityLevel) => void; onMove: (direction: 'up' | 'down') => void }) {
  const body = useRef<HTMLDivElement>(null);
  // The menu keeps focus on the item the swap took away: the thread's level takes it (else the first).
  useLayoutEffect(() => focusAfterSwap(() => body.current?.querySelector<HTMLElement>('[data-priority-level-on]') ?? body.current?.querySelector<HTMLElement>('[data-priority-level-choice]')), []);
  return (
    <div ref={body} data-priority-levels="">
      <Menu.Item className="ib-pmi ib-zb" label="Priority level" closeOnClick={false} onClick={onBack} data-priority-level-back="">
        <Icon name="chevL" size={14} />
        Priority level
      </Menu.Item>
      {INBOX_PRIORITY_LEVELS.map(({ level, short, name }) => (
        <Menu.Item
          key={level}
          className="ib-pmi"
          label={`${short} ${name}`}
          onClick={() => onLevel(level)}
          data-priority-level-choice={level}
          data-priority-level-on={shown.level === level ? '' : undefined}
          aria-checked={shown.level === level}
          role="menuitemradio"
        >
          {shown.level === level ? <Icon name="check" size={13} /> : <span className="ib-pmi-slot" aria-hidden="true" />}
          <PriorityLevelChip level={level} />
          {name}
        </Menu.Item>
      ))}
      {shown.level !== null && (shown.canUp || shown.canDown) && <Menu.Separator className="ib-pm-sep" />}
      {shown.level !== null && shown.canUp && (
        <Menu.Item className="ib-pmi" label="Move up" onClick={() => onMove('up')} data-priority-move="up">
          <Icon name="arrowUp" size={15} />
          Move up
        </Menu.Item>
      )}
      {shown.level !== null && shown.canDown && (
        <Menu.Item className="ib-pmi" label="Move down" onClick={() => onMove('down')} data-priority-move="down">
          <Icon name="arrowDown" size={15} />
          Move down
        </Menu.Item>
      )}
    </div>
  );
}
