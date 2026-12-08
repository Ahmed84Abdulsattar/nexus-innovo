import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceValue, LiveValue, TrendResponse } from '@nexus/shared';
import { ReportedValue } from '../src/components/data/ReportedValue';
import { chartChoices, TREND_CHARTS } from '../src/features/energy/charts/choices';
import { nameplateLabel, nameplateUnit } from '../src/features/equipment/format';
import { ParameterTiles } from '../src/features/explorer/components/ParameterTiles';
import {
  formatByHint,
  formatHintedNumber,
  hintAxisLabel,
  hintInstant,
} from '../src/lib/format-reported';
import { EXPLORER_DG, mockDeviceCard as explorerDeviceCard } from '../src/test/explorer';
import { server } from '../src/test/server';
import { energyAsset, renderEnergy, serveEnergyData, setWidth } from './energy-helpers';

// QA of the web side of Ahmed's data decisions (branch data-decisions-web on main 7af0e50):
// Q84 / Q91 readable Unix times and durations from `displayFormat` (0 stays 0, never 1970), Q85
// nameplate units and labels only from the API, Q72 / Q94 energy chart series only from `energyRole`
// (AC Sub-Meter `mt_power` is a load), and "—" for a missing value, never 0.

vi.mock('../src/features/energy/charts/echarts', () => ({
  createChart: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }),
}));

afterEach(() => vi.unstubAllGlobals());

/** 2025-10-08T20:00:00Z: Dubai midnight of 9 Oct 2025 (still 8 Oct in UTC). */
const DUBAI_MIDNIGHT = 1_759_953_600;

describe('Q84 / Q91: hinted values read in Asia/Dubai, and a reported 0 is never a 1970 date', () => {
  it('dates a Unix time by the Dubai day, not the UTC day', () => {
    expect(formatByHint(DUBAI_MIDNIGHT, 'unix_seconds')).toMatch(/^09 Oct 2025,? 00:00:00$/);
    expect(formatByHint(DUBAI_MIDNIGHT - 1, 'unix_seconds')).toMatch(/^08 Oct 2025,? 23:59:59$/);
    expect(hintInstant(DUBAI_MIDNIGHT, 'unix_seconds')).toBe('2025-10-08T20:00:00.000Z');
  });

  it('keeps 0 as "0" in every helper: value, tooltip and axis tick', () => {
    for (const format of ['unix_seconds', 'duration_seconds'] as const) {
      expect(formatByHint(0, format)).toBeNull();
      expect(formatHintedNumber(0, format)).toBe('0');
      expect(hintAxisLabel(0, format)).toBe('0');
      expect(hintInstant(0, format)).toBeNull();
    }
  });

  it('renders a reported 0 time as "0" with the API unit: no <time>, no 1970, no title', () => {
    const { container } = render(<ReportedValue value={0} unit="s" displayFormat="unix_seconds" />);
    expect(container.textContent).toBe('0 s');
    expect(container.querySelector('time')).toBeNull();
    expect(container.textContent).not.toMatch(/1970/);
  });

  it('never changes the reported value: the title carries it exactly, with the API unit', () => {
    render(<ReportedValue value={86_399.5} unit="Sec" displayFormat="duration_seconds" />);
    const shown = screen.getByText('23 h 59 min');
    expect(shown).toHaveAttribute('title', 'Reported value: 86399.5 Sec');
    expect(shown).toHaveAttribute('data-reported', '86399.5');
  });

  it('shows text a hinted parameter sent exactly as sent (no parse, no guess)', () => {
    const { container } = render(
      <ReportedValue value="1760000000" unit={null} displayFormat="unix_seconds" />,
    );
    expect(container.textContent).toBe('1760000000');
  });
});

describe('Q85: nameplate units and labels come only from the API', () => {
  it('gives no unit or label for a key the API did not send, prototype names included', () => {
    for (const key of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'kva']) {
      expect(nameplateUnit({ units: {} }, key)).toBeNull();
      expect(nameplateLabel({ labels: {} }, key)).toBeNull();
      expect(nameplateUnit({}, key)).toBeNull();
      expect(nameplateLabel({ labels: undefined }, key)).toBeNull();
    }
  });

  it('treats a blank unit or label as none, and returns a sent one unchanged', () => {
    expect(nameplateUnit({ units: { capacity: '   ' } }, 'capacity')).toBeNull();
    expect(nameplateLabel({ labels: { capacity: '' } }, 'capacity')).toBeNull();
    expect(nameplateUnit({ units: { capacity: ' L ' } }, 'capacity')).toBe(' L ');
    expect(nameplateLabel({ labels: { capacity: 'Fuel tank capacity' } }, 'capacity')).toBe(
      'Fuel tank capacity',
    );
  });
});

const live = (
  key: string,
  displayName: string | null,
  unit: string | null,
  energyRole: LiveValue['energyRole'],
  value: LiveValue['value'],
  displayFormat: LiveValue['displayFormat'] = null,
): LiveValue => ({ key, displayName, unit, energyRole, displayFormat, value });

/** Serves the trends and records every request. */
function serveTrends() {
  const calls: { assetId: string; parameter: string }[] = [];
  server.use(
    http.get('*/v1/assets/:assetId/trend', ({ params, request }) => {
      const url = new URL(request.url);
      const call = {
        assetId: String(params['assetId']),
        parameter: url.searchParams.get('parameter') ?? '',
      };
      calls.push(call);
      const body: TrendResponse = {
        assetId: call.assetId,
        parameter: call.parameter,
        displayName: null,
        unit: null,
        range: 'day',
        from: '2026-11-30T20:00:00.000Z',
        to: '2026-12-01T20:00:00.000Z',
        resolution: '1h',
        bucketSeconds: 3600,
        timezone: 'Asia/Dubai',
        withheld: false,
        points: [],
      };
      return HttpResponse.json(body);
    }),
  );
  return calls;
}

describe('Q72 / Q94: the energy charts follow energyRole only', () => {
  // An AC Sub-Meter's `mt_power` is tagged `load` (migration 0017, Q94); the DG's `watt` too. The
  // last asset carries a key tagged `load` under one name and an untagged value under the same key
  // as the sub-meter: only the tagged value counts.
  const SUB_METER = energyAsset(11, 'Sub-meter A', 'mains', 'connected', [
    live('mt_power', 'Total Active Power', 'kW', 'load', 42.5),
  ]);
  const GEN = energyAsset(12, 'Gen 1', 'diesel_generator', 'running', [
    live('watt', 'Generator Total Active Power', 'kW', 'load', 300),
  ]);
  const UNTAGGED_METER = energyAsset(13, 'Sub-meter B', 'mains', 'connected', [
    live('mt_power', 'Total Active Power', 'kW', null, 10),
  ]);
  const PV = energyAsset(14, 'PV 1', 'solar', 'connected', [
    live('inv_power', 'Inverter Total Power', 'kW', 'generation', 80),
    // A key the old code put on the Load chart, here tagged as generation by the data: it follows the tag.
    live('watt', 'Odd power', 'kW', 'generation', 5),
  ]);

  it('chartChoices: the AC Sub-Meter mt_power is a load choice; untagged values are never offered', () => {
    const load = chartChoices([SUB_METER, GEN, UNTAGGED_METER, PV], 'load');
    expect(load.map((c) => [c.key, c.assets.map((a) => a.name)])).toEqual([
      ['mt_power', ['Sub-meter A']],
      ['watt', ['Gen 1']],
    ]);
    const generation = chartChoices([SUB_METER, GEN, UNTAGGED_METER, PV], 'generation');
    expect(generation.map((c) => [c.key, c.assets.map((a) => a.name)])).toEqual([
      ['inv_power', ['PV 1']],
      ['watt', ['PV 1']],
    ]);
    // The charts are defined by role only.
    expect(TREND_CHARTS.map((c) => c.role)).toEqual(['load', 'generation']);
  });

  it('a null role, a missing role or a non-number value is never charted', () => {
    const odd = energyAsset(20, 'Odd', 'mains', null, [
      live('a', 'A', 'kW', null, 1),
      { key: 'b', displayName: 'B', unit: 'kW', value: 2 } as LiveValue, // no energyRole field
      live('c', 'C', 'kW', 'load', 'n/a'),
      live('d', 'D', 'kW', 'load', true),
    ]);
    expect(chartChoices([odd], 'load')).toEqual([]);
    expect(chartChoices([odd], 'generation')).toEqual([]);
  });

  it('the page: the Load chart offers the sub-meter mt_power and asks the trend for that asset', async () => {
    const user = userEvent.setup();
    serveEnergyData([SUB_METER, GEN, UNTAGGED_METER, PV]);
    const calls = serveTrends();
    renderEnergy();
    const load = await screen.findByRole('region', { name: 'Load' });
    const value = await within(load).findByLabelText('Value');
    expect(
      within(value)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Total Active Power (kW)', 'Generator Total Active Power (kW)']);
    // The first choice is the sub-meter's load; only the tagged sub-meter is offered.
    expect(
      within(load)
        .getAllByRole('checkbox')
        .map((box) => box.closest('label')?.textContent),
    ).toEqual(['Sub-meter A']);
    await waitFor(() =>
      expect(calls).toContainEqual({ assetId: SUB_METER.assetId, parameter: 'mt_power' }),
    );
    expect(calls.some((c) => c.assetId === UNTAGGED_METER.assetId)).toBe(false);

    await user.selectOptions(value, 'watt');
    await waitFor(() => expect(calls).toContainEqual({ assetId: GEN.assetId, parameter: 'watt' }));
    // The generation-tagged `watt` of the PV never feeds the Load chart.
    expect(calls.some((c) => c.assetId === PV.assetId && c.parameter === 'watt')).toBe(false);
    const solar = screen.getByRole('region', { name: 'Solar generation' });
    expect(
      within(within(solar).getByLabelText('Value'))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Inverter Total Power (kW)', 'Odd power (kW)']);
  });
});

describe('energy table: hinted values, a reported 0 and a missing value', () => {
  const DG = energyAsset(31, 'DG-H', 'diesel_generator', 'running', [
    live('t_fill', 'Fill start', null, null, 1_760_000_000, 'unix_seconds'),
    live('d_idle', 'Idle Run Hour', 'Sec', null, 12_300, 'duration_seconds'),
  ]);
  const DG_ZERO = energyAsset(32, 'DG-Z', 'diesel_generator', 'stopped', [
    live('t_fill', 'Fill start', null, null, 0, 'unix_seconds'),
    // d_idle not in this packet: "—", never 0.
  ]);

  async function rowsOf() {
    const region = await screen.findByRole('region', { name: 'DG Set energy assets' });
    const rows = within(region).getAllByRole('row');
    return {
      region,
      hinted: rows.find((r) => within(r).queryByText('DG-H'))!,
      zero: rows.find((r) => within(r).queryByText('DG-Z'))!,
    };
  }

  it('desktop: Dubai date-time and h min for positive values, 0 as 0, missing as "—"', async () => {
    serveEnergyData([DG, DG_ZERO]);
    serveTrends();
    renderEnergy();
    const { hinted, zero } = await rowsOf();
    expect(within(hinted).getByText(/^09 Oct 2025,? 12:53:20$/).tagName).toBe('TIME');
    expect(within(hinted).getByText('3 h 25 min')).toHaveAttribute(
      'title',
      'Reported value: 12300 Sec',
    );
    expect(zero.textContent).not.toMatch(/1970/);
    const cells = within(zero).getAllByRole('cell');
    expect(cells.some((c) => c.textContent === '0')).toBe(true);
    const missing = cells.find((c) => c.querySelector('[data-missing]'));
    expect(missing?.textContent).toMatch(/^—/);
    expect(missing?.textContent).not.toMatch(/\b0\b/);
    expect(within(missing!).getByText('Not in the last packet')).toHaveClass('sr-only');
  });

  it('phone (390 px): the cards show the same readable values', async () => {
    setWidth(390);
    serveEnergyData([DG, DG_ZERO]);
    serveTrends();
    renderEnergy();
    await screen.findByText('DG-H');
    expect(screen.getByText(/^09 Oct 2025,? 12:53:20$/)).toBeInTheDocument();
    expect(screen.getByText('3 h 25 min')).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/1970/);
  });
});

describe('explorer tiles (S7-01) with display hints', () => {
  it('reads a positive time readably, keeps a 0 duration as "0 Sec", and a missing value as "—" with a time', async () => {
    const asset = EXPLORER_DG();
    const card = explorerDeviceCard(asset.id)!;
    const ts = '2026-12-01T06:00:00.000Z';
    const base = { category: 'fuel', dataType: 'number', ts } as const;
    const values: DeviceValue[] = [
      {
        ...base,
        key: 't_fill',
        displayName: 'Fill start',
        unit: null,
        displayFormat: 'unix_seconds',
        value: DUBAI_MIDNIGHT,
      },
      {
        ...base,
        key: 'd_idle',
        displayName: 'Idle Run Hour',
        unit: 'Sec',
        displayFormat: 'duration_seconds',
        value: 0,
      },
    ];
    server.use(
      http.get('*/v1/assets/:assetId/parameters', () =>
        HttpResponse.json({
          assetId: asset.id,
          items: [
            {
              key: 't_fill',
              displayName: 'Fill start',
              unit: null,
              displayFormat: 'unix_seconds',
              dataType: 'number',
              category: 'fuel',
              lastSeenAt: ts,
            },
            {
              key: 'd_idle',
              displayName: 'Idle Run Hour',
              unit: 'Sec',
              displayFormat: 'duration_seconds',
              dataType: 'number',
              category: 'fuel',
              lastSeenAt: ts,
            },
            {
              key: 't_drain',
              displayName: 'Drain start',
              unit: null,
              displayFormat: 'unix_seconds',
              dataType: 'number',
              category: 'fuel',
              lastSeenAt: '2026-11-30T10:00:00.000Z',
            },
          ],
        }),
      ),
      http.get('*/v1/assets/:assetId', () =>
        HttpResponse.json({
          ...card,
          latest: { ...card.latest, ts, receivedAt: ts, stale: false, offline: false, values },
        }),
      ),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ParameterTiles
          assetId={asset.id}
          canReadLatest
          chartedKeys={new Set()}
          canAdd
          showAdd={false}
          onChart={() => {}}
          onAdd={() => {}}
        />
      </QueryClientProvider>,
    );
    const time = await screen.findByText(/^09 Oct 2025,? 00:00:00$/);
    expect(time.tagName).toBe('TIME');
    expect(time).toHaveAttribute('title', `Reported value: ${DUBAI_MIDNIGHT}`);
    // The 0 duration: "0" with the API unit, no hint text.
    const zero = screen.getByText('0');
    expect(zero.parentElement?.textContent).toBe('0Sec');
    expect(document.body.textContent).not.toMatch(/0 min|1970/);
    // Not in the latest packet: "—" with when it was last seen (Dubai), never 0 or a date of 0.
    const missing = document.querySelector('[data-missing]')!;
    expect(missing.textContent).toMatch(/^—/);
    expect(within(missing as HTMLElement).getByText(/last seen/)).toBeInTheDocument();
    expect(within(missing as HTMLElement).getByText(/14:00/)).toBeInTheDocument();
    client.clear();
  });
});
