/**
 * Which thread's Move to project… dialog is open, and the window callbacks it toasts and refreshes through.
 * The menus that ask (CopyMenus.tsx, RowMenu.tsx) and the dialog they draw are far apart, and the dialog must
 * not take new props through App.tsx, so the ask and the latest projectWrites callbacks live here.
 * One dialog at a time: each menu mounts a host, and the first to render claims the draw.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ProjectFolder } from '../api';
import type { ListModel } from '../api';
import type { InboxToastModel } from '../components/Toast';
import { machineOf, selfMachineId } from '../inboxUrl';

export interface ThreadMoveAsk {
  threadId: string;
  projectId: string;
}

/** The callbacks projectWrites already holds. Latest call wins; the dialog reads them when it acts, not on each render. */
export interface MoveWindowHost {
  showToast: (toast: Omit<InboxToastModel, 'id'>) => void;
  dismissToast: () => void;
  refreshList: (adopt: boolean) => Promise<unknown>;
  say: (text: string) => void;
  latestRef: { readonly current: ListModel | null };
}

let asked: ThreadMoveAsk | null = null;
let windowHost: MoveWindowHost | null = null;
let drawer: symbol | null = null;
const listeners = new Set<() => void>();
const drawerListeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function subscribeDrawer(listener: () => void): () => void {
  drawerListeners.add(listener);
  return () => drawerListeners.delete(listener);
}

/** Move to project… picked. The host that holds the draw opens the dialog. */
export function startThreadMove(threadId: string, projectId: string): void {
  asked = { threadId, projectId };
  changed();
}

/** The dialog closed (moved, cancelled, or Escape). */
export function endThreadMove(): void {
  if (!asked) return;
  asked = null;
  changed();
}

export function useThreadMoveAsk(): ThreadMoveAsk | null {
  return useSyncExternalStore(subscribe, () => asked, () => null);
}

/** Stored at the start of projectWrites, so a later render's callbacks are the ones a click uses. */
export function setMoveWindowHost(host: MoveWindowHost): void {
  windowHost = host;
}

export function moveWindowHost(): MoveWindowHost | null {
  return windowHost;
}

/**
 * The first host to render draws. Claiming during render (not in an effect) means a second host in the same
 * commit sees the claim and draws nothing. Releasing notifies, so the other host can take the draw.
 */
export function useMoveDrawer(): boolean {
  const id = useState(() => Symbol())[0];
  const owns = useSyncExternalStore(subscribeDrawer, () => drawer === id, () => false);
  if (drawer === null) drawer = id;
  useEffect(() => () => {
    if (drawer !== id) return;
    drawer = null;
    for (const listener of drawerListeners) listener();
  }, [id]);
  return owns || drawer === id;
}

/**
 * Projects the dialog may offer: heads on the thread's machine (this machine when the thread is local),
 * except the project the row shows. The list already names heads; a merged member is not one.
 */
export function moveProjectChoices(projects: readonly ProjectFolder[] | undefined, threadId: string, currentProjectId: string): ProjectFolder[] {
  const home = machineOf(threadId);
  const self = selfMachineId();
  return (projects ?? []).filter((project) => {
    if (project.id === currentProjectId || project.merged_into) return false;
    if (home) return project.machine === home;
    return !project.machine || project.machine === self;
  });
}

/** Clears the ask, the draw and the window host. Tests only. */
export function resetThreadMoveForTests(): void {
  asked = null;
  windowHost = null;
  drawer = null;
  changed();
  for (const listener of drawerListeners) listener();
}
