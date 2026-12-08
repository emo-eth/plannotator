/**
 * A thread's Move to project… (its … menu, its row's menu): `POST /api/inbox/threads/:id/project`,
 * `{ project_id }`, on the thread's own machine (a linked one through its door, mark `thread-project`).
 * Undo is the same route with the answer's `from`. The list follows from the refresh the dialog asks for.
 */
import type { InboxThreadMove } from '@plannotator/core/inbox-types';
import { apiPost } from '../../api';
import { hasMachineMark, inboxUrl, machineOf } from '../../inboxUrl';

export function moveThread(threadId: string, projectId: string): Promise<InboxThreadMove> {
  return apiPost(inboxUrl(`/threads/${encodeURIComponent(threadId)}/project`, undefined, machineOf(threadId)), { project_id: projectId });
}

/** Whether the thread's machine takes Move to project… (this Inbox always; a linked one once its list says `thread-project`). */
export function canMoveThread(threadId: string): boolean {
  return hasMachineMark(machineOf(threadId), 'thread-project');
}
