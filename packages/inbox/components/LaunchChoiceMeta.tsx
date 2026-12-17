import { launchChoiceLine } from '@plannotator/core/inbox-launch-choice';
import type { InboxLaunchRecord } from '@plannotator/core/inbox-types';
export function LaunchChoiceMeta({ launch }: { launch: Pick<InboxLaunchRecord, 'model' | 'effort' | 'primary_agent'> }) {
  const line = launchChoiceLine(launch);
  if (!line) return null;
  return (
    <>
      <span className="ib-tdot" aria-hidden="true" />
      <span data-launch-choice="">{line}</span>
    </>
  );
}
