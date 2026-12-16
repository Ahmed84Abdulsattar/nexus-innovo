import { cn } from '../../../components/ui/cn';

/**
 * Text a person typed (a description, a resolution note), as plain text only: never HTML, never a link. Its direction
 * is its own (`bdi`, `dir="auto"`), so right-to-left text cannot reorder what is around it, and every line has its own
 * too (`plaintext`), so an Arabic first line does not reorder an English one below it; long words wrap, line breaks
 * stay, and the box clips anything that would spill out (plan DI-05, security review L3).
 */
export function UserText({
  text,
  className,
  clamp = false,
}: {
  text: string;
  className?: string | undefined;
  /** Only the first three lines; the whole text must be one press away. */
  clamp?: boolean;
}) {
  return (
    <bdi
      dir="auto"
      data-user-text=""
      className={cn(
        'max-w-full overflow-hidden py-0.5 [overflow-wrap:anywhere] whitespace-pre-line',
        // Never both: `block` would undo the display that line-clamp needs.
        clamp ? 'line-clamp-3' : 'block',
        className,
      )}
    >
      <span className="block whitespace-pre-line [unicode-bidi:plaintext]">{text}</span>
    </bdi>
  );
}
