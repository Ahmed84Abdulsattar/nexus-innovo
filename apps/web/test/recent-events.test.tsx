import type { PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessProvider, type Access } from '../src/auth';
import type { MapAdapterProps } from '../src/components/map/adapter';
import { DeviceCardPage } from '../src/features/equipment/DeviceCardPage';
import { ProjectPage } from '../src/features/project/ProjectPage';
import {
  EVENT_ASSETS,
  EVENT_PROJECT_A,
  createEventsFake,
  eventsHandlers,
  sampleEvents,
  type EventsFake,
} from '../src/test/events';
import { mockAssets } from '../src/test/projectLive';
import { server } from '../src/test/server';

/**
 * D21-04e: recent DATOMS events on the device card (10), the asset side panel (5) and the project
 * page (5), against the MSW fake of the planned events API. Without `events.read` there is no
 * section and no request, and cached events are never drawn.
 */
vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({
  default: (_props: MapAdapterProps) => <div data-testid="adapter" />,
}));

const BASE: PermissionKey[] = ['portfolio.read', 'project.read', 'asset.read'];
const withEvents: Access = {
  status: 'signed-in',
  permissions: [...BASE, 'events.read'],
  allProjects: false,
};
const without: Access = { status: 'signed-in', permissions: BASE, allProjects: false };

let fake: EventsFake;
beforeEach(() => {
  fake = createEventsFake();
  server.use(...eventsHandlers(fake));
});
afterEach(() => {
  vi.useRealTimers();
});

function renderAt(path: string, access: Access) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (current: Access) => (
    <AccessProvider access={current}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="projects/:projectId" element={<ProjectPage />} />
            <Route path="assets/:assetId" element={<DeviceCardPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>
  );
  const view = render(tree(access));
  return { ...view, client, setAccess: (next: Access) => view.rerender(tree(next)) };
}

const eventRequests = () => fake.requests.filter((r) => r.path.includes('/events'));
const generator = EVENT_ASSETS.generator;
const cardPath = `/assets/${generator.id}`;
const projectPath = `/projects/${EVENT_PROJECT_A.id}`;

describe('device card', () => {
  it('lists the asset\'s newest events as reported, with "See all"', async () => {
    renderAt(cardPath, withEvents);
    const panel = await screen.findByRole('region', { name: 'Recent DATOMS events' });
    const list = await within(panel).findByRole('list', {
      name: 'Recent DATOMS events of this asset',
    });
    // The generator's three events, newest first: the revocation, the violation, DG turned on.
    const items = within(list).getAllByRole('article');
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent('revocation');
    expect(items[1]).toHaveTextContent('Fuel level below 20 %');
    expect(items[2]).toHaveTextContent('DG turned on');
    // The asset is the card's own: not repeated in each row.
    expect(within(list).queryByText(generator.name)).toBeNull();
    // "See all" filters by the asset only (Q90): the list shows the same events as this panel.
    expect(within(panel).getByRole('link', { name: 'See all in Notifications' })).toHaveAttribute(
      'href',
      `/notifications?asset=${generator.id}`,
    );
    const request = eventRequests().find((r) => r.path === `/v1/assets/${generator.id}/events`)!;
    expect(request.query['limit']).toBe('10');
  });

  it('says so when the asset has no events', async () => {
    renderAt(`/assets/${mockAssets(EVENT_PROJECT_A.id)[1]!.id}`, withEvents);
    const panel = await screen.findByRole('region', { name: 'Recent DATOMS events' });
    expect(
      await within(panel).findByText('No events recorded for this asset in the last 7 days.'),
    ).toBeInTheDocument();
  });

  it('shows no panel and makes no request without events.read', async () => {
    renderAt(cardPath, without);
    await screen.findByRole('region', { name: 'Latest values' });
    expect(screen.queryByRole('region', { name: 'Recent DATOMS events' })).toBeNull();
    expect(eventRequests()).toEqual([]);
  });

  it('drops the panel, cached rows included, when events.read goes', async () => {
    const view = renderAt(cardPath, withEvents);
    await screen.findByRole('list', { name: 'Recent DATOMS events of this asset' });
    view.setAccess(without);
    expect(screen.queryByRole('region', { name: 'Recent DATOMS events' })).toBeNull();
    expect(screen.queryByText('Fuel level below 20 %')).toBeNull();
  });

  it('shows an error with a retry, never rows', async () => {
    server.use(
      http.get('*/v1/assets/:assetId/events', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Error', status: 503, detail: 'Down.' },
          { status: 503 },
        ),
      ),
    );
    renderAt(cardPath, withEvents);
    const panel = await screen.findByRole('region', { name: 'Recent DATOMS events' });
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Try again');
  });

  it('renders hostile text literally', async () => {
    const [base] = sampleEvents();
    fake = createEventsFake({
      events: [
        { ...base!, message: '<img src=x onerror="alert(1)">', ruleTemplateName: '<b>x</b>' },
      ],
    });
    server.use(...eventsHandlers(fake));
    const { container } = renderAt(cardPath, withEvents);
    expect(await screen.findByText('<img src=x onerror="alert(1)">')).toBeInTheDocument();
    expect(container.querySelector('img, b')).toBeNull();
  });

  it('asks again every 60 s while open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    renderAt(cardPath, withEvents);
    await screen.findByRole('list', { name: 'Recent DATOMS events of this asset' });
    const count = () => eventRequests().length;
    const before = count();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await waitFor(() => expect(count()).toBe(before + 1));
  });

  it('has no axe violations', async () => {
    const { container } = renderAt(cardPath, withEvents);
    await screen.findByRole('list', { name: 'Recent DATOMS events of this asset' });
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('asset side panel', () => {
  it('lists the newest 5 events of the selected asset', async () => {
    renderAt(`${projectPath}?asset=${generator.id}`, withEvents);
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    const list = await within(panel).findByRole('list', {
      name: 'Recent DATOMS events of this asset',
    });
    expect(within(list).getAllByRole('article')).toHaveLength(3);
    const request = eventRequests().find((r) => r.path === `/v1/assets/${generator.id}/events`)!;
    expect(request.query['limit']).toBe('5');
    // "See all" filters by the asset only, never by the open project (Q90).
    expect(within(panel).getByRole('link', { name: 'See all in Notifications' })).toHaveAttribute(
      'href',
      `/notifications?asset=${generator.id}`,
    );
  });

  it('has no events section and asks nothing without events.read', async () => {
    renderAt(`${projectPath}?asset=${generator.id}`, without);
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    expect(within(panel).queryByRole('region', { name: 'Recent DATOMS events' })).toBeNull();
    await screen.findAllByRole('list', { name: 'By asset type' });
    expect(eventRequests()).toEqual([]);
  });
});

describe('project page', () => {
  it('shows a "Recent events" box with the newest 5 events of the project', async () => {
    renderAt(projectPath, withEvents);
    const box = (await screen.findByRole('heading', { name: 'Recent events' })).closest('section')!;
    const list = await within(box).findByRole('list', {
      name: 'Recent DATOMS events of this project',
    });
    expect(within(list).getAllByRole('article')).toHaveLength(5);
    // Every row names its asset (or "Site"), as reported.
    expect(within(list).getAllByText(generator.name).length).toBeGreaterThan(0);
    expect(within(box).getByRole('link', { name: 'See all in Notifications' })).toHaveAttribute(
      'href',
      `/notifications?project=${EVENT_PROJECT_A.id}`,
    );
    const request = eventRequests().find((r) => r.path === '/v1/events')!;
    expect(request.query['projectId']).toBe(EVENT_PROJECT_A.id);
    expect(request.query['limit']).toBe('5');
  });

  it('says so when the project has no events', async () => {
    fake = createEventsFake({ events: [] });
    server.use(...eventsHandlers(fake));
    renderAt(projectPath, withEvents);
    expect(
      await screen.findByText('No events recorded for this project in the last 7 days.'),
    ).toBeInTheDocument();
  });

  it('has no box and asks nothing without events.read', async () => {
    renderAt(projectPath, without);
    await screen.findAllByRole('list', { name: 'By asset type' });
    expect(screen.queryByRole('heading', { name: 'Recent events' })).toBeNull();
    expect(eventRequests()).toEqual([]);
  });

  it('has no axe violations', async () => {
    const { container } = renderAt(projectPath, withEvents);
    await screen.findByRole('list', { name: 'Recent DATOMS events of this project' });
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});
