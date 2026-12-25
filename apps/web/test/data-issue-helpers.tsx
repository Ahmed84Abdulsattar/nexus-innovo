import type { PermissionKey } from '@nexus/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { AccessProvider, type Access } from '../src/auth';
import { DataIssueProvider } from '../src/features/data-issues';

/** Shared set-up of the data issue tests (DI-05): the pages under the app's one report dialog. */

/** The seeded viewer role (db/schema.sql). */
export const VIEWER: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'data_issue.report',
];
export const without = (keys: PermissionKey[], key: PermissionKey) => keys.filter((k) => k !== key);

/** `GET /v1/me` ids of two people. */
export const USER = 'f1000000-0000-4000-8000-000000000001';
export const OTHER_USER = 'f1000000-0000-4000-8000-000000000002';

export const signedIn = (
  permissions: PermissionKey[],
  scopeKey = 'all',
  userId = USER,
): Access => ({
  status: 'signed-in',
  permissions,
  allProjects: true,
  scopeKey,
  userId,
});
/** The session ended; an explicit sign-out also raises `signOuts`. */
export const SIGNED_OUT: Access = { status: 'signed-out', permissions: [], allProjects: false };

function Where() {
  const location = useLocation();
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>;
}

export function renderWithDialog(
  children: ReactNode,
  { path = '/', access = signedIn(VIEWER) }: { path?: string; access?: Access } = {},
) {
  const client = createQueryClient({ retry: false });
  const tree = (current: Access, content: ReactNode) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <AccessProvider access={current}>
          <DataIssueProvider>
            {content}
            <Where />
          </DataIssueProvider>
        </AccessProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const result = render(tree(access, children));
  return {
    ...result,
    client,
    /** The same page with another `/v1/me` answer, or other content (a refresh took something away). */
    update: (next: { access?: Access; children?: ReactNode }) =>
      result.rerender(tree(next.access ?? access, next.children ?? children)),
  };
}

/** Fake window width for matchMedia `(min-width: Npx)` queries. */
export function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0);
    return {
      matches: width >= min,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });
}
