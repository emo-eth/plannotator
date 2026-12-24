import { useRef } from 'react';
import { Icon } from '../icons';
import { isComposingKey } from '../shortcuts/guards';
import type { SettingsSection } from '../settingsRoute';

interface Props {
  query: string;
  onQuery: (query: string) => void;
  results: readonly SettingsSection[];
  onOpen?: (section: SettingsSection) => void;
}

export function SettingsSearch({ query, onQuery, results, onOpen }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const searching = !!query.trim();
  const clear = () => {
    onQuery('');
    input.current?.focus();
  };
  return (
    <>
      <div className="ib-sfind">
        <Icon name="search" size={15} />
        <input
          ref={input}
          type="search"
          aria-label="Search settings"
          placeholder="Search settings"
          value={query}
          onChange={(event) => onQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (isComposingKey(event.nativeEvent)) return;
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              clear();
            } else if (event.key === 'Enter' && searching && results.length) {
              event.preventDefault();
              onOpen?.(results[0]);
            }
          }}
        />
        {query && (
          <button type="button" className="ib-lflt-clear" aria-label="Clear search" onClick={clear}>
            <Icon name="x" />
          </button>
        )}
      </div>
      <div role="status" className={results.length ? 'ib-sr' : 'ib-sfind-empty'}>
        {searching && (results.length ? `${results.length} matching ${results.length === 1 ? 'section' : 'sections'}` : 'No settings found')}
      </div>
    </>
  );
}
