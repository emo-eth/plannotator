/** Settings → Agents' "Inbox defaults" save (packages/server/inbox-launch.ts): one agent's model and effort, replaced whole. */
import { post, type InboxLaunchSettings } from '../../api';
import { inboxUrl } from '../../inboxUrl';
import type { InboxLaunchDefault } from '../../launchSettingsModel';

/** `{}` clears the agent's entry: New message starts it on the agent's own default again. Answers the launch settings as they stand. */
export const launchDefaults = (agent: string, defaults: InboxLaunchDefault) => post<{ launch: InboxLaunchSettings }>(inboxUrl('/launch/settings'), { agent, defaults });
