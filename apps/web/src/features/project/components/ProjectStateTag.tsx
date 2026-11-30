import { useConfig } from '../../../api/queries';
import { markerToken } from '../../../components/map';
import { Tag } from '../../../components/ui';

/** "in_bid" becomes "In bid" when /v1/config does not name the state (never a guess at a meaning). */
function humanize(key: string): string {
  const text = key.replaceAll('_', ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The project state as text plus its `state-*` token. The label comes from `/v1/config`
 * `enums.projectStates`; the colour only from the state key, and `unknown` is hollow.
 */
export function ProjectStateTag({ state }: { state: string }) {
  const config = useConfig();
  const label = config.data?.enums.projectStates.find((entry) => entry.key === state)?.label;
  const token = markerToken({ kind: 'project', colorKey: state });
  return <Tag label={label ?? humanize(state)} token={token} hollow={token === 'status-unknown'} />;
}
