/** Both thread menus open the window's one Move to project… dialog. */
import { useSyncExternalStore } from 'react';
import type { ProjectFolder } from '../api';
import { machineOf, selfMachineId } from '../inboxUrl';

export interface ThreadMoveAsk {
  threadId: string;
  projectId: string;
}

let asked: ThreadMoveAsk | null = null;
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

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
