/**
 * Layout invariants, measured in a real browser (GRO-498). happy-dom computes no layout, so a DOM test cannot see a
 * row squashed by its flex container, text clipped by `overflow: hidden`, or two rows drawn over each other. These
 * checks read the boxes the browser laid out (`getBoundingClientRect`, `scrollHeight`) and name every break they find.
 *
 * For a list of rows (a dialog's options, a menu's items, the Inbox list's rows), `layoutProblems(scope, { rows })`
 * reports:
 *  - clipped: an element that clips (`overflow` other than visible) whose content is taller than its box, or wider
 *    than its box without `text-overflow: ellipsis` (an ellipsis is a cut on purpose; a cut line of text is not);
 *    a screen-reader-only element (clipped to nothing) is skipped;
 *  - spill: a descendant drawn outside its row (the row is too small for what it holds);
 *  - short: a row lower than `minRowHeight` (a squashed touch target);
 *  - overlap: two rows whose boxes cross;
 *  - offscreen: the scope, or a `mustShow` element, not wholly inside the viewport;
 *  - unscrollable: rows taller than the `scroller` box, and the box does not scroll.
 *
 * `expectSoundLayout(scope, options)` fails with that list. The bug it was written for: the Move to project dialog's
 * rows had `min-height: 36px` in a `max-height` flex column, so the browser shrank each row to 36px and cut its name
 * and path in half. Geometry, not pixels: no screenshot baseline, the same answer on every machine and font hinting.
 */
import { expect, type Locator } from '@playwright/test';

export interface LayoutOptions {
  /** The rows, a selector inside the scope. */
  rows: string;
  /** The rows' scroll box, a selector inside the scope: when given, rows taller than it must make it scroll. */
  scroller?: string;
  /** The least height a row may have, in CSS px. Default 0 (any). */
  minRowHeight?: number;
  /** Elements, selectors inside the scope, that must be wholly on screen (the dialog's buttons). */
  mustShow?: string[];
  /** At least this many rows, so a check never passes on an empty list. Default 1. */
  minRows?: number;
}

/** Each break in the scope's layout, as a sentence naming the element and the sizes. Empty when sound. */
export async function layoutProblems(scope: Locator, options: LayoutOptions): Promise<string[]> {
  return scope.evaluate((root, opts) => {
    const out: string[] = [];
    const slack = 1;
    const name = (el: Element) => {
      const cls = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : '';
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
      return `<${el.tagName.toLowerCase()}${cls}>${text ? ` "${text}"` : ''}`;
    };
    const px = (n: number) => Math.round(n * 10) / 10;
    const view = { w: document.documentElement.clientWidth, h: document.documentElement.clientHeight };
    const onScreen = (el: Element, what: string) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return out.push(`offscreen: ${what} ${name(el)} has no box`);
      if (r.left < -slack || r.top < -slack || r.right > view.w + slack || r.bottom > view.h + slack)
        out.push(`offscreen: ${what} ${name(el)} at ${px(r.left)},${px(r.top)}-${px(r.right)},${px(r.bottom)} in a ${view.w}x${view.h} viewport`);
    };
    onScreen(root, 'scope');
    for (const sel of opts.mustShow ?? []) {
      const el = root.querySelector(sel);
      if (!el) out.push(`offscreen: ${sel} is not in the scope`);
      else onScreen(el, sel);
    }

    const rows = [...root.querySelectorAll(opts.rows)];
    if (rows.length < (opts.minRows ?? 1)) out.push(`rows: ${rows.length} match ${opts.rows}, expected at least ${opts.minRows ?? 1}`);
    const boxes = rows.map((row) => row.getBoundingClientRect());

    rows.forEach((row, i) => {
      const box = boxes[i]!;
      if (box.height < (opts.minRowHeight ?? 0) - slack) out.push(`short: ${name(row)} is ${px(box.height)}px high, at least ${opts.minRowHeight} expected`);
      for (const el of [row, ...row.querySelectorAll('*')]) {
        const style = getComputedStyle(el);
        // Not drawn, or drawn for screen readers only (`.ib-sr`: a 1 px box clipped to nothing), so nothing shows to clip.
        if (style.display === 'none' || style.visibility === 'hidden' || style.clip === 'rect(0px, 0px, 0px, 0px)') continue;
        const html = el as HTMLElement;
        const clipsY = style.overflowY !== 'visible';
        const clipsX = style.overflowX !== 'visible';
        if (clipsY && html.scrollHeight > html.clientHeight + slack)
          out.push(`clipped: ${name(el)} shows ${html.clientHeight}px of ${html.scrollHeight}px high content`);
        if (clipsX && style.textOverflow !== 'ellipsis' && html.scrollWidth > html.clientWidth + slack)
          out.push(`clipped: ${name(el)} shows ${html.clientWidth}px of ${html.scrollWidth}px wide content, with no ellipsis`);
        if (el === row) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.top < box.top - slack || r.bottom > box.bottom + slack || r.left < box.left - slack || r.right > box.right + slack)
          out.push(`spill: ${name(el)} (${px(r.top)}-${px(r.bottom)}, ${px(r.left)}-${px(r.right)}) is outside its row ${name(row)} (${px(box.top)}-${px(box.bottom)}, ${px(box.left)}-${px(box.right)})`);
      }
    });

    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > slack && h > slack) out.push(`overlap: ${name(rows[i]!)} and ${name(rows[j]!)} cross by ${px(h)}px`);
      }

    const scroller = opts.scroller ? (root.querySelector(opts.scroller) as HTMLElement | null) : null;
    if (opts.scroller && !scroller) out.push(`unscrollable: ${opts.scroller} is not in the scope`);
    if (scroller && rows.length > 0) {
      const top = Math.min(...boxes.map((b) => b.top));
      const bottom = Math.max(...boxes.map((b) => b.bottom));
      const tall = bottom - top > scroller.clientHeight + slack;
      const scrolls = ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight;
      if (tall && !scrolls)
        out.push(`unscrollable: ${rows.length} rows span ${px(bottom - top)}px in ${name(scroller)} ${scroller.clientHeight}px high, which does not scroll`);
    }
    return out;
  }, options);
}

/** Fails with every break `layoutProblems` finds; `what` names the surface in the message. */
export async function expectSoundLayout(scope: Locator, options: LayoutOptions, what: string): Promise<void> {
  await expect(scope).toBeVisible();
  const problems = await layoutProblems(scope, options);
  expect(problems, `${what}: layout problems\n  ${problems.join('\n  ')}`).toEqual([]);
}
