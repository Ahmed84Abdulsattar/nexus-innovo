import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { hasPermission, useAccess } from '../../auth';
import { Button } from '../../components/ui';
import { MAX_SEARCH_LENGTH, parseFilters } from '../../features/portfolio/filters';
import { PORTFOLIO } from '../navigation';

const icon = (
  <svg
    aria-hidden="true"
    viewBox="0 0 24 24"
    className="size-5 shrink-0"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <circle cx="11" cy="11" r="7" />
    <path d="m21 21-4.3-4.3" />
  </svg>
);

/**
 * Project search in the header (S1-05b): Enter opens the portfolio with the text in its own `q` filter, so the
 * API searches the caller's projects only and a link reproduces the result. On the portfolio it shows the
 * current `q` and keeps the other filters. Shown only to people who may open the portfolio.
 * Wide screens get the box; phones get an icon button that opens the same box, with a Search button,
 * under the header.
 */
export function GlobalSearch({ label = 'Project search in the header' }: { label?: string }) {
  const access = useAccess();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const onPortfolio = pathname === PORTFOLIO.to;
  const current = onPortfolio ? parseFilters(new URLSearchParams(search)).q : '';
  const [text, setText] = useState(current);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);

  // The box follows the address (the portfolio's own search, "Clear filters", Back, another page).
  useEffect(() => setText(current), [current]);
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  // The flexible space stays, so the rest of the header does not move.
  if (!hasPermission(access, PORTFOLIO.permission)) return <div className="flex-1" />;

  const close = () => {
    setOpen(false);
    // On a wide screen the button is not displayed, so this does nothing and the box keeps the focus.
    toggle.current?.focus();
  };
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && open) close();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const params = new URLSearchParams(onPortfolio ? search : '');
    const q = text.trim();
    if (q) params.set('q', q);
    else params.delete('q');
    void navigate({ pathname: PORTFOLIO.to, search: params.toString() }, { replace: onPortfolio });
    if (open) close();
  };

  return (
    <div
      role="search"
      aria-label={label}
      className="flex min-w-0 flex-1 justify-end md:justify-center"
    >
      <button
        ref={toggle}
        type="button"
        aria-label="Search projects"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-fg hover:bg-surface md:hidden"
      >
        {icon}
      </button>
      <form
        onSubmit={submit}
        className={`max-md:absolute max-md:inset-x-0 max-md:top-full max-md:z-30 max-md:gap-2 max-md:border-b max-md:border-border max-md:bg-surface-raised max-md:p-3 max-md:shadow-pop md:flex md:w-full md:max-w-md ${open ? 'flex' : 'hidden'}`}
      >
        {/* The field itself is the pill, so the element in focus carries the focus ring (base :focus-visible). */}
        <label className="relative flex min-w-0 flex-1 items-center text-fg-muted">
          <span className="pointer-events-none absolute left-4 inline-flex">{icon}</span>
          <span className="sr-only">Search projects</span>
          <input
            ref={input}
            type="search"
            value={text}
            maxLength={MAX_SEARCH_LENGTH}
            placeholder="Search projects"
            autoComplete="off"
            enterKeyHint="search"
            onChange={(event) => setText(event.target.value)}
            onKeyDown={closeOnEscape}
            className="min-h-11 w-full min-w-0 rounded-full border border-border bg-surface pr-4 pl-11 text-sm text-fg placeholder:text-fg-muted"
          />
        </label>
        <Button type="submit" className="md:hidden" onKeyDown={closeOnEscape}>
          Search
        </Button>
      </form>
    </div>
  );
}
