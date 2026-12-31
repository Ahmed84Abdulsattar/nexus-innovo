import { SkeletonText } from './Skeleton';

/**
 * Skeleton with an accessible status. Pass `label` to say what is loading. The status is there at once for screen
 * readers; the skeleton shows only after 300 ms, so a quick answer does not flash it.
 */
export function LoadingState({ label = 'Loading…' }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="space-y-3 p-2">
      <span className="sr-only">{label}</span>
      <SkeletonText />
    </div>
  );
}
