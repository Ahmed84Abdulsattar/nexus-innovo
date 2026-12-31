import { cn } from '../ui/cn';

/**
 * A skeleton block: the shape of content that is loading (docs/11 "Loading"). It stays invisible for the first
 * 300 ms (`cue-delay`), then shows a quiet sheen. Decorative: the region it sits in says what is loading
 * (`LoadingState`, `aria-busy`). Never "—" while loading: "—" means the source sent nothing (hard rule 1).
 */
export function Skeleton({ className, inline = false }: { className?: string; inline?: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-skeleton=""
      className={cn(
        'skeleton cue-delay',
        inline ? 'inline-block h-[1em] w-12 align-middle' : 'block h-4 w-full',
        className,
      )}
    />
  );
}

/** A few lines of text that are loading: the first shorter, like a heading. */
export function SkeletonText({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <span aria-hidden="true" className={cn('block space-y-3', className)}>
      {Array.from({ length: lines }, (_, i) => (
        <Skeleton
          key={i}
          className={i === 0 ? 'h-5 w-1/3' : i === lines - 1 ? 'w-2/3' : 'w-full'}
        />
      ))}
    </span>
  );
}
