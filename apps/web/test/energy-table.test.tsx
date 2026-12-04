import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  energyAsset,
  energyPath,
  MIXED,
  renderEnergy,
  serveEnergyData,
  setWidth,
  watt,
} from './energy-helpers';

// jsdom has no canvas: the chart module is a no-op here (the charts are tested in energy-charts).
vi.mock('../src/features/energy/charts/echarts', () => ({
  createChart: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }),
}));

afterEach(() => vi.unstubAllGlobals());

const table = (name: string) => screen.findByRole('region', { name: `${name} energy assets` });
const headers = (region: HTMLElement) =>
  within(region)
    .getAllByRole('columnheader')
    .map((th) => th.querySelector('button > span')?.textContent ?? '');
const names = (region: HTMLElement) =>
  within(region)
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('link')[0]!.textContent);
const location = () => screen.getByTestId('location').textContent ?? '';

describe('energy table (S5-07)', () => {
  it('builds one table per type with a column per energy parameter the API returned', async () => {
    serveEnergyData(MIXED);
    renderEnergy();
    const dg = await table('DG Set');
    // The base columns, then the parameters in the API's order, with the API's display names.
    expect(headers(dg)).toEqual([
      'Name',
      'DATOMS status',
      'Status sinceobserved by Nexus',
      'Last data',
      'Generator Active Energy',
      'Generator Total Active Power',
    ]);
    expect(headers(await table('Solar Inverter'))).toContain('Inverter Total Power');
    expect(headers(await table('AC Sub-Meter'))).toContain('Total Active Power');
    // No ownership, no totals.
    expect(
      screen.queryByText(/\b(owner|ownership|owned|hired|total load|ratio|co2)\b/i),
    ).toBeNull();

    // Values exactly as reported with the API's unit; a reported 0 stays 0; a value the packet did
    // not carry is "—".
    const rows = within(dg).getAllByRole('row');
    const dg3020 = rows.find((r) => within(r).queryByText('DG-3020'))!;
    expect(within(dg3020).getByText('312.5 kW')).toBeInTheDocument();
    expect(within(dg3020).getByText('18,432.25 kWh')).toBeInTheDocument();
    expect(within(dg3020).getByText('running')).toBeInTheDocument();
    expect(within(dg3020).getByText(/10:15/)).toBeInTheDocument(); // status since, Dubai time
    expect(within(dg3020).getByText('Updated')).toBeInTheDocument();
    const dg2709 = rows.find((r) => within(r).queryByText('DG-2709'))!;
    expect(within(dg2709).getByText('0 kW')).toBeInTheDocument();
    expect(within(dg2709).getByText('—')).toBeInTheDocument();
    expect(within(dg2709).getByText('No data for 24 h')).toBeInTheDocument();

    // A fuel tank with no packet and no status: no parameter columns, "No data yet".
    const tank = await table('Fuel Tank');
    // The shared freshness line says "— No data yet"; the missing "Status since" is "—" too.
    expect(within(tank).getByText('No data yet', { selector: '[data-freshness]' })).toBeVisible();
    expect(within(tank).getByText('No status yet')).toBeInTheDocument();

    // Rows link to the device card.
    expect(within(dg3020).getByRole('link', { name: 'DG-3020' })).toHaveAttribute(
      'href',
      `/assets/${MIXED[0]!.assetId}`,
    );
  });

  it('sorts by a column header and keeps the sort in the URL', async () => {
    const user = userEvent.setup();
    serveEnergyData(MIXED);
    renderEnergy();
    const dg = await table('DG Set');
    expect(names(dg)).toEqual(['DG-2709', 'DG-3020']);
    const power = within(dg).getByRole('button', { name: /Generator Total Active Power/ });
    await user.click(power);
    expect(location()).toContain('sort=v%3Awatt');
    expect(names(await table('DG Set'))).toEqual(['DG-2709', 'DG-3020']);
    await user.click(within(await table('DG Set')).getByRole('button', { name: /Total Active/ }));
    expect(location()).toContain('sort=-v%3Awatt');
    const sorted = await table('DG Set');
    expect(names(sorted)).toEqual(['DG-3020', 'DG-2709']);
    expect(
      within(sorted).getByRole('columnheader', { name: /Generator Total Active Power/ }),
    ).toHaveAttribute('aria-sort', 'descending');
  });

  it('falls back to the name when the URL sorts by a parameter no row reports', async () => {
    serveEnergyData(MIXED);
    renderEnergy(`${energyPath}?sort=-v:not_a_column`);
    const dg = await table('DG Set');
    expect(names(dg)).toEqual(['DG-2709', 'DG-3020']);
    expect(within(dg).getByRole('columnheader', { name: /^Name/ })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
  });

  it('filters by type and DATOMS status from the URL, with options from the data', async () => {
    const user = userEvent.setup();
    serveEnergyData(MIXED);
    renderEnergy(`${energyPath}?type=diesel_generator&status=running`);
    const dg = await table('DG Set');
    expect(names(dg)).toEqual(['DG-3020']);
    expect(screen.queryByRole('region', { name: 'Solar Inverter energy assets' })).toBeNull();

    const status = screen.getByLabelText('DATOMS status');
    expect(
      within(status)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All statuses', 'connected', 'No status yet', 'running', 'stopped']);
    await user.selectOptions(status, 'No status yet');
    expect(location()).toContain('status=%7Enone');
    expect(await screen.findByText('No energy assets match')).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: 'Clear filters' })[0]!);
    expect(location()).toBe('');
    expect(await table('Solar Inverter')).toBeInTheDocument();
  });

  it('pages through a large project and keeps the page in the URL', async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 120 }, (_, i) =>
      energyAsset(i + 1, `DG ${String(i + 1).padStart(3, '0')}`, 'diesel_generator', 'running', [
        watt(i),
      ]),
    );
    serveEnergyData(many);
    renderEnergy();
    const first = await table('DG Set');
    expect(within(first).getAllByRole('row')).toHaveLength(51);
    expect(screen.getByText(/120 of 120 energy assets · rows 1–50/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(location()).toContain('page=2');
    expect(names(await table('DG Set'))[0]).toBe('DG 051');
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument();
  });

  it('shows cards on a phone, with every column of the type and a sort control', async () => {
    setWidth(390);
    serveEnergyData(MIXED);
    renderEnergy();
    const heading = await screen.findByRole('heading', { name: /DG Set/ });
    const section = heading.closest('section')!;
    expect(within(section).queryByRole('table')).toBeNull();
    const cards = within(section).getAllByRole('listitem');
    expect(cards).toHaveLength(2);
    expect(within(cards[1]!).getByText('Generator Total Active Power')).toBeInTheDocument();
    expect(within(cards[1]!).getByText('312.5 kW')).toBeInTheDocument();
    expect(screen.getByLabelText('Sort by')).toBeInTheDocument();
  });

  it('says so when the project has no energy assets', async () => {
    serveEnergyData([]);
    renderEnergy();
    expect(await screen.findByText('No energy assets yet')).toBeInTheDocument();
  });
});
