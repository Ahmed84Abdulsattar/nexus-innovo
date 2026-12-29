import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { NO_PROJECT_FILTERS } from '../src/api/queries';
import {
  MAX_SEARCH_LENGTH,
  hasActiveFilters,
  parseFilters,
  toSearchParams,
} from '../src/features/portfolio/filters';
import { ViewTabs, type PortfolioView } from '../src/features/portfolio/components/ViewTabs';

const DISTRICT = '00000000-0000-4000-8000-00000000000a';

describe('portfolio filters in the URL', () => {
  it('the default view has a clean URL, and a view round-trips through the query string', () => {
    expect(toSearchParams(NO_PROJECT_FILTERS).toString()).toBe('');
    const view = {
      q: 'tower 9',
      state: 'central_store',
      type: 'Residential',
      district: DISTRICT,
      sort: '-updatedAt' as const,
    };
    expect(parseFilters(toSearchParams(view))).toEqual(view);
  });

  it('ignores a malformed link instead of sending it to the API', () => {
    const parsed = parseFilters(
      new URLSearchParams({ district: 'nope', sort: 'size', q: `  ${'a'.repeat(300)}  ` }),
    );
    expect(parsed.district).toBe('');
    expect(parsed.sort).toBe('name');
    expect(parsed.q).toHaveLength(MAX_SEARCH_LENGTH);
  });

  it('keeps a type as long as the API accepts (512 characters), and cuts a longer one', () => {
    const long = 'x'.repeat(512);
    expect(parseFilters(new URLSearchParams({ type: long })).type).toBe(long);
    expect(parseFilters(new URLSearchParams({ type: `${long}y` })).type).toBe(long);
  });

  it('the sort alone is not a filter', () => {
    expect(hasActiveFilters({ ...NO_PROJECT_FILTERS, sort: '-name' })).toBe(false);
    expect(hasActiveFilters({ ...NO_PROJECT_FILTERS, type: 'x' })).toBe(true);
  });
});

describe('ViewTabs (phone: map and list)', () => {
  function Harness() {
    const [view, setView] = useState<PortfolioView>('map');
    return <ViewTabs view={view} onChange={setView} />;
  }

  it('marks the selected tab, switches on click and moves with the arrow keys', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const map = screen.getByRole('tab', { name: 'Map' });
    const list = screen.getByRole('tab', { name: 'List' });
    expect(map).toHaveAttribute('aria-selected', 'true');
    await user.click(list);
    expect(list).toHaveAttribute('aria-selected', 'true');
    expect(map).toHaveAttribute('aria-selected', 'false');
    list.focus();
    await user.keyboard('{ArrowLeft}');
    expect(map).toHaveAttribute('aria-selected', 'true');
    expect(map).toHaveFocus();
    await user.keyboard('{End}');
    expect(list).toHaveAttribute('aria-selected', 'true');
  });

  it('every tab is a 44 px target', () => {
    render(<Harness />);
    for (const tab of screen.getAllByRole('tab')) expect(tab.className).toMatch(/min-h-11/);
  });
});
