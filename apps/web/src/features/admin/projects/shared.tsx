import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { FieldOrigin } from '@nexus/shared';
import { PageLayout } from '../../../app/layout';
import { ADMIN_DESTINATIONS, visible } from '../../../app/navigation';
import { useAccess } from '../../../auth';
import { ErrorState, FOCUS_RING } from '../../../components/feedback';
import { Button, Tag } from '../../../components/ui';
import { SEARCH_DEBOUNCE_MS } from '../../../lib/useUrlFilters';

/** The API refuses control and invisible characters in a search; pasted text often has them. */
export const searchText = (raw: string) => raw.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 100);

/** A search box that is not in the URL: its text reaches the query a moment after the last key. */
export function useSearchText() {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setQ(searchText(text).trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);
  return { text, setText, q };
}

export const PROJECTS_PATH = '/admin/projects';
export const projectPath = (projectId: string) =>
  `${PROJECTS_PATH}/${encodeURIComponent(projectId)}`;

/** The admin section list beside every page of this screen. */
export function ProjectsLayout({ children }: { children: ReactNode }) {
  const sections = visible(useAccess(), ADMIN_DESTINATIONS);
  return (
    <PageLayout
      listLabel="Admin sections"
      list={
        <ul className="space-y-1">
          {sections.map((item) => (
            <li key={item.to}>
              <Link
                to={item.to}
                aria-current={item.to === PROJECTS_PATH ? 'page' : undefined}
                className="flex min-h-11 items-center rounded-md px-3 text-sm font-medium hover:bg-surface aria-[current=page]:bg-selected"
              >
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      }
    >
      {children}
    </PageLayout>
  );
}

const ORIGIN_LABELS: Record<FieldOrigin, string> = {
  source: 'From DATOMS',
  admin: 'Set by an admin',
};

/** Who owns the position or the type (`locationOrigin`, `typeOrigin`; ADR 0012 section 4.4). */
export function OwnerTag({ origin }: { origin: FieldOrigin }) {
  return <Tag label={ORIGIN_LABELS[origin]} hollow={origin === 'source'} />;
}

/** What the last change did, as a polite status line. `focus`: the button that did it is gone, so the line takes over. */
export function useNotice() {
  const [notice, setNotice] = useState<{ text: ReactNode; focus: boolean } | null>(null);
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (notice?.focus) line.current?.focus();
  }, [notice]);
  return {
    say: (text: ReactNode, focus = false) => setNotice({ text, focus }),
    clear: () => setNotice(null),
    /** For a `ConfirmDialog` whose opener went away with the change: pass it as `onCloseAutoFocus`. */
    takeFocus: (event: Event) => {
      if (!notice?.focus) return;
      event.preventDefault();
      line.current?.focus();
    },
    element: (
      <p
        ref={line}
        role="status"
        tabIndex={-1}
        className={`text-sm font-medium [overflow-wrap:anywhere] empty:hidden ${FOCUS_RING}`}
      >
        {notice?.text}
      </p>
    ),
  };
}

/** "Load more" under a cursor-paged list; a failed page keeps the rows and offers a retry. */
export function LoadMore({
  query,
  label,
  onPress,
}: {
  query: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    error: unknown;
    fetchNextPage: () => Promise<unknown>;
  };
  label: string;
  /** `useLoadMoreFocus().pressed`. */
  onPress: (button: HTMLElement) => void;
}) {
  if (query.isFetchNextPageError) {
    return (
      <ErrorState
        error={query.error}
        retrying={query.isFetchingNextPage}
        onRetry={() => void query.fetchNextPage()}
      />
    );
  }
  if (!query.hasNextPage) return null;
  return (
    <div>
      <Button
        variant="secondary"
        // aria-disabled, not disabled: a disabled button would drop the keyboard focus.
        aria-disabled={query.isFetchingNextPage || undefined}
        className="aria-disabled:cursor-wait aria-disabled:opacity-60"
        onClick={(event) => {
          if (query.isFetchingNextPage) return;
          onPress(event.currentTarget);
          void query.fetchNextPage();
        }}
      >
        {query.isFetchingNextPage ? 'Loading…' : label}
      </Button>
    </div>
  );
}
