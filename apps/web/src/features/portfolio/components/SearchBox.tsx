import { useEffect, useRef, useState } from 'react';
import { MAX_SEARCH_LENGTH } from '../filters';

/** Wait this long after the last key before the list is asked again (one request per pause). */
export const SEARCH_DEBOUNCE_MS = 300;

/**
 * Search by name or code (`q`). Typing is debounced; Enter searches at once; the clear button (44 px)
 * empties it. `value` is the text in the URL: when it changes from outside (Back, "Clear filters"),
 * the box follows, but never while the user's own typed text is still waiting to be sent.
 */
export function SearchBox({
  value,
  onSearch,
  debounceMs = SEARCH_DEBOUNCE_MS,
}: {
  value: string;
  onSearch: (text: string) => void;
  debounceMs?: number;
}) {
  const [text, setText] = useState(value);
  const sent = useRef(value);

  useEffect(() => {
    if (value !== sent.current) {
      sent.current = value;
      setText(value);
    }
  }, [value]);

  useEffect(() => {
    const next = text.trim();
    if (next === sent.current) return;
    const timer = setTimeout(() => {
      sent.current = next;
      onSearch(next);
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [text, debounceMs, onSearch]);

  function flush(next: string) {
    sent.current = next;
    onSearch(next);
  }

  return (
    <form
      role="search"
      aria-label="Search projects"
      onSubmit={(event) => {
        event.preventDefault();
        flush(text.trim());
      }}
      className="relative"
    >
      <label htmlFor="project-search" className="sr-only">
        Search projects by name or code
      </label>
      <input
        id="project-search"
        type="search"
        value={text}
        maxLength={MAX_SEARCH_LENGTH}
        placeholder="Search by name or code"
        autoComplete="off"
        onChange={(event) => setText(event.target.value.slice(0, MAX_SEARCH_LENGTH))}
        className="block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-3 pr-12 text-sm text-fg placeholder:text-fg-muted [&::-webkit-search-cancel-button]:hidden"
      />
      {text ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            setText('');
            flush('');
          }}
          className="absolute inset-y-0 right-0 inline-flex min-w-11 items-center justify-center rounded-md text-fg-muted hover:text-fg"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="size-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          >
            <path d="m3.5 3.5 9 9m0-9-9 9" />
          </svg>
        </button>
      ) : null}
    </form>
  );
}
