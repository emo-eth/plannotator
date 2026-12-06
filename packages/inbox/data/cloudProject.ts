import type { InboxCloudAgentView } from '@plannotator/core/inbox-cloud';
import { apiPost, type CloudAgentsModel } from '../api';
import { inboxUrl } from '../inboxUrl';

/** The cloud agents with the projects one can be set to (its one owned project, GRO-324), as Settings lists them. */
export type CloudAgentsWithProjects = CloudAgentsModel & { projects?: { id: string; name: string }[] };

/** An object, so a test can swap `set` as it swaps `inboxApi`'s calls. */
export const cloudProjectApi = {
  /** The one project its replies wake it for; null for none. `409 project_owned` when another agent has it. */
  set: (session: string, projectId: string | null) =>
    apiPost<CloudAgentsWithProjects & { agent: InboxCloudAgentView }>(inboxUrl(`/cloud-agents/${encodeURIComponent(session)}/project`), { project_id: projectId }),
};
