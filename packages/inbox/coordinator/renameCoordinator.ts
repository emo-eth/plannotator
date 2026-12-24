/**
 * Rename… on a coordinator's sidebar entry (CoordinatorParts.tsx `NavEntry`): the chat's own "Rename coordinator…"
 * (thread/ThreadNameField.tsx), saved through the same route, with the window's toast and spoken line, since the chat
 * may not be open.
 *
 * True when the field may close: kept, or held for a linked computer that is away (the toast says so). A refusal shows
 * its words in the toast and leaves the field open.
 */
import type { InboxCoordinator } from '../../shared/inbox/coordinator-types';
import { InboxHeldError } from '../api';
import { moveWindowHost } from '../thread/threadMove';
import { errorToast } from '../toastError';
import { coordinatorWrites } from './coordinatorStore';

export async function renameCoordinator(coordinator: InboxCoordinator, name: string): Promise<boolean> {
  const host = moveWindowHost();
  try {
    await coordinatorWrites.rename(coordinator, name);
  } catch (cause) {
    host?.showToast(errorToast(cause, 'The name did not change.'));
    return cause instanceof InboxHeldError;
  }
  host?.say(`Renamed to ${name}.`);
  return true;
}
