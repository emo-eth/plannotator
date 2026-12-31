/**
 * A Grok bot whose wake address was taken away works in Ranch's Corral now (fork GRO-1167). The window says so where
 * the person would answer it: here, above the reply box, and in place of "Saved for" under a reply that waits
 * (`DeliveryLineText`). It never stops a reply. The server says which bot and where (`connection.corral`).
 */
import { INBOX_CLOUD_HOSTS } from '@plannotator/core/inbox-cloud';
import { INBOX_CORRAL_TEXT } from '../deliveryLine';
import { Icon } from '../icons';
import { CorralWords } from './DeliveryLineText';
import { useLiveSessions } from './NewMessage';

/** `to`: the session the reply goes to, one of `among`. Only a Grok bot's connection is read. */
export function CorralNote({ threadId, to, among, parked }: { threadId: string; to: string | null; among: readonly { session: string; host: string | null }[]; parked?: boolean }) {
  const bot = to !== null && among.find((one) => one.session === to)?.host === INBOX_CLOUD_HOSTS['grok-bot'] ? to : null;
  const { model } = useLiveSessions(threadId, bot, bot !== null, undefined, parked);
  const href = bot !== null && model?.asker?.session === bot ? model.asker.connection?.corral : undefined;
  if (!href) return null;
  return (
    <p className="ib-sessnote" data-corral-note="">
      <Icon name="info" size={15} />
      <span>
        <CorralWords text={INBOX_CORRAL_TEXT} href={href} />
      </span>
    </p>
  );
}
