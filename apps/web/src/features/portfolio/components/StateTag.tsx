import { markerToken } from '../../../components/map';
import { Tag } from '../../../components/ui';

/** "in_bid" becomes "In bid" when /v1/config does not name the state (never a guess at a meaning). */
export function humanize(key: string): string {
  const text = key.replaceAll('_', ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * A project state as text plus its state token (docs/11: the text is always there, so the colour is
 * never the only signal). The label comes from `/v1/config` `enums.projectStates`; the colour only
 * from the state key through the existing `state-*` tokens, and `unknown` is hollow.
 */
export function StateTag({ state, label }: { state: string; label?: string | undefined }) {
  const token = markerToken({ kind: 'project', colorKey: state });
  return <Tag label={label ?? humanize(state)} token={token} hollow={token === 'status-unknown'} />;
}
