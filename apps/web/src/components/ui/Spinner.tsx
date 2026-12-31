import { cn } from './cn';

/**
 * A spinner: one arc turning (`spin`, tailwind.css). Decorative: whatever uses it says in words what is busy
 * (`aria-busy`, a label or a status). With reduced motion it pulses instead of turning.
 */
export function Spinner({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      className={cn('spin size-4 shrink-0', className)}
      data-spinner=""
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
      <path
        d="M21 12a9 9 0 0 0-9-9"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** The check a button shows for a moment after its work succeeded. */
export function CheckIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('size-4 shrink-0', className)}
    >
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}
