import { markerToken } from '../../../components/map';
import { Tag } from '../../../components/ui';
import { NO_STATUS_LABEL } from '../format';

/**
 * A DATOMS status: the label exactly as DATOMS reported it (`sourceValue`) with the colour of the
 * Nexus display bucket (`display`, from the status map). No status yet, or a label nobody mapped,
 * is the neutral hollow dot. The text is always there, so colour is never the only signal (docs/11).
 */
export function StatusTag({
  sourceValue,
  display,
}: {
  sourceValue: string | null;
  display: string;
}) {
  const token = markerToken({ kind: 'asset', colorKey: display });
  return (
    <Tag
      label={sourceValue && sourceValue.trim() !== '' ? sourceValue : NO_STATUS_LABEL}
      token={token}
      hollow={token === 'status-unknown'}
    />
  );
}
