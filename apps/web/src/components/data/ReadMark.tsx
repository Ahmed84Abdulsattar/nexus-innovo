/** Unread is told by text and a dot, never by colour alone. */
export function ReadMark({ read }: { read: boolean }) {
  return read ? (
    <span className="text-xs text-fg-muted">Read</span>
  ) : (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
      <span aria-hidden="true" className="size-2.5 rounded-full border-2 border-fg bg-accent" />
      Unread
    </span>
  );
}
