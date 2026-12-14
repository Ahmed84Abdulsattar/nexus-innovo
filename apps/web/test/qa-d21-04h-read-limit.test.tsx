import type { PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationBell } from '../src/app/layout/NotificationBell';
import { AccessProvider, type Access } from '../src/auth';
import type { MapAdapterProps } from '../src/components/map/adapter';
import { ProjectPage } from '../src/features/project/ProjectPage';
import {
  EVENT_ASSETS,
  EVENT_PROJECT_A,
  createEventsFake,
  type EventsFake,
} from '../src/test/events';
import { server } from '../src/test/server';

/**
 * D21-04h QA (security review L5, re-check Low-2): the API answers 429 when one user has more than 4 event reads
 * running (`MAX_EVENT_READS_PER_USER`, apps/api/src/modules/events/event-read-limiter.ts), and the web retries such a
 * 429 once, after its Retry-After (`eventReadRetry`, apps/web/src/api/queries/useEvents.ts).
 * This fake applies the same rule (LIMIT in flight; the reads stay open until released) to the header bell plus the
 * project page with an asset selected, which shows the project's "Recent events" box AND the asset side panel's
 * "Recent DATOMS events".
 */
vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({
  default: (_props: MapAdapterProps) => <div data-testid="adapter" />,
}));

const PERMISSIONS: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'events.read',
];
const access: Access = { status: 'signed-in', permissions: PERMISSIONS, allProjects: false };

/** The API's MAX_EVENT_READS_PER_USER (the web cannot import the API; keep the two equal). */
const LIMIT = 4;

let fake: EventsFake;
let inFlight = 0;
let maxInFlight = 0;
let arrived = 0;
let refused = 0;
/** A slow database: every admitted read stays open until the test calls `release` (reads of 0.5 to 2 s were measured
 * on 1 M events on a busy machine, migration 0018), so the order of the reads, not the timing, decides the result. */
let release: () => void = () => {};
beforeEach(() => {
  fake = createEventsFake();
  inFlight = 0;
  maxInFlight = 0;
  arrived = 0;
  refused = 0;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The three reads the API limits; like the API, a read above LIMIT in flight is refused with 429.
  const limited = async ({ request }: { request: Request }) => {
    arrived += 1;
    if (inFlight >= LIMIT) {
      refused += 1;
      return HttpResponse.json(
        { type: 'about:blank', title: 'Too Many Requests', status: 429, detail: 'Too many.' },
        {
          status: 429,
          headers: { 'Content-Type': 'application/problem+json', 'Retry-After': '1' },
        },
      );
    }
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await gate;
      const url = new URL(request.url);
      const response = fake.handle({
        method: 'GET',
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
      } as never);
      return HttpResponse.json(response.body as Record<string, unknown>, {
        status: response.status,
      });
    } finally {
      inFlight -= 1;
    }
  };
  server.use(
    http.get('*/v1/events/unread-count', limited),
    http.get('*/v1/events', limited),
    http.get('*/v1/assets/:assetId/events', limited),
  );
});

function renderProjectWithAsset() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <AccessProvider access={access}>
      <QueryClientProvider client={client}>
        <MemoryRouter
          initialEntries={[`/projects/${EVENT_PROJECT_A.id}?asset=${EVENT_ASSETS.generator.id}`]}
        >
          <NotificationBell />
          <Routes>
            <Route path="projects/:projectId" element={<ProjectPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>,
  );
}

/** All three screens show events: the bell its unread count, the project box and the side panel their lists. */
async function expectEventsEverywhere() {
  await screen.findByRole('link', { name: /^Notifications, \d+ unread$/ });
  await screen.findByRole('list', { name: 'Recent DATOMS events of this project' });
  const panel = await screen.findByRole('region', { name: 'Selected asset' });
  const section = within(panel).getByRole('region', { name: 'Recent DATOMS events' });
  await within(section).findByRole('list', { name: 'Recent DATOMS events of this asset' });
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
}

describe('L5 read limit vs. the screens that read events at the same time', () => {
  // Was a KNOWN BUG (QA D21-04h P1, security re-check Low-2): with a limit of 2 the third of these reads was refused
  // and its section showed "Too many requests". Fixed by the limit of 4 and one retry of a 429.
  it('the project page with an asset selected never has an event read refused by the per-user limit', async () => {
    renderProjectWithAsset();
    await waitFor(() => expect(arrived).toBeGreaterThanOrEqual(3));
    // All three are in flight at once, and none is refused.
    expect(maxInFlight).toBe(3);
    release();
    await waitFor(() => expect(inFlight).toBe(0));
    expect(refused).toBe(0);
    await expectEventsEverywhere();
  });

  it('a read refused because another tab holds the rest is asked again after Retry-After and shows events', async () => {
    // Another tab of the same user already has 2 reads running for the whole test.
    inFlight = 2;
    renderProjectWithAsset();
    await waitFor(() => expect(arrived).toBeGreaterThanOrEqual(3));
    expect(refused).toBe(1);
    release();
    // The refused read comes back once, after Retry-After (1 s), and is admitted.
    await waitFor(() => expect(arrived).toBe(4), { timeout: 3000 });
    await waitFor(() => expect(inFlight).toBe(2));
    expect(refused).toBe(1);
    await expectEventsEverywhere();
  });
});
