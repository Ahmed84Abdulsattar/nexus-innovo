import { cn } from '../../../components/ui/cn';

/** A speech bubble with lines: a note from a person, not an alarm sign. */
export function NoteIcon({ className = 'size-5' }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className={cn('shrink-0', className)}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 5h16v11H11l-4 4v-4H4z" />
      <path d="M8 9h8M8 12.5h5" />
    </svg>
  );
}
