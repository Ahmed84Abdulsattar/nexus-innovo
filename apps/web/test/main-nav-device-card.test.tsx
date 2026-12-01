import type { PermissionKey } from '@nexus/shared';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { MainNav } from '../src/app/layout/MainNav';
import { AccessProvider, type Access } from '../src/auth';

/**
 * S6-07 QA: a device card opened from a project keeps the project's items in the main nav. The link
 * puts the project id in the router state; MainNav uses it only on `/assets/*` and only as a UUID.
 */
const PROJECT = '00000000-0000-4000-8000-00000000e001';
const ASSET = 'a0000000-0000-4000-8000-00e001000001';
const permissions: PermissionKey[] = ['portfolio.read', 'project.read', 'asset.read'];
const access: Access = { status: 'signed-in', permissions, allProjects: false };

function renderNav(pathname: string, state?: unknown) {
  render(
    <AccessProvider access={access}>
      <MemoryRouter initialEntries={[{ pathname, state }]}>
        <MainNav />
      </MemoryRouter>
    </AccessProvider>,
  );
  return within(screen.getByRole('navigation', { name: 'Main' }));
}

const labels = (nav: ReturnType<typeof renderNav>) =>
  nav.getAllByRole('link').map((link) => link.textContent);

describe('main nav on the device card', () => {
  it('keeps Project, Equipment and Energy for the project the card was opened from', () => {
    const nav = renderNav(`/assets/${ASSET}`, { projectId: PROJECT, from: 'status=running' });
    expect(labels(nav)).toEqual(['Portfolio', 'Project', 'Equipment', 'Energy']);
    expect(nav.getByRole('link', { name: 'Equipment' })).toHaveAttribute(
      'href',
      `/projects/${PROJECT}/equipment`,
    );
  });

  it('shows no project items without that state (a direct link or a reload elsewhere)', () => {
    expect(labels(renderNav(`/assets/${ASSET}`))).toEqual(['Portfolio']);
  });

  it.each([['../admin'], [42], [{ id: PROJECT }]])('ignores a project id of %j', (projectId) => {
    expect(labels(renderNav(`/assets/${ASSET}`, { projectId }))).toEqual(['Portfolio']);
  });

  it('uses the state only on a device card', () => {
    expect(labels(renderNav('/explorer', { projectId: PROJECT }))).toEqual(['Portfolio']);
  });
});
