import type { EnergyValues } from '@nexus/shared';
import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ValuesAsOf } from '../src/components/data/ValuesAsOf';
import { energyAsset, renderEnergy, serveEnergyData, setWidth, watt } from './energy-helpers';
import { FRESHNESS_LABELS } from '../src/components/data/labels';

/**
 * QA round 2 of Q93 (545d71d): `ValuesAsOf` and the energy page at the widths of docs/11 (1440 desktop, 390 phone).
 * The values time appears only when it differs from last seen; Stale / Offline still follow `ts`.
 */
vi.mock('../src/features/energy/charts/echarts', () => ({
  createChart: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }),
}));
afterEach(() => vi.unstubAllGlobals());

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const DAY = 86_400_000;
const fmt = (s: string) => `F(${s})`;

describe('ValuesAsOf', () => {
  it('renders nothing when valuesTs is missing, null or equal to ts', () => {
    for (const valuesTs of [undefined, null, '2026-11-30T10:00:00.000Z']) {
      const { container, unmount } = render(
        <ValuesAsOf ts="2026-11-30T10:00:00.000Z" valuesTs={valuesTs} format={fmt} />,
      );
      expect(container.textContent).toBe('');
      unmount();
    }
  });

  it('shows the values time with a machine-readable datetime; falls back to the raw time if format gives null', () => {
    const { container, rerender } = render(
      <ValuesAsOf ts="2026-11-30T10:00:00.000Z" valuesTs="2026-11-27T06:00:00.000Z" format={fmt} />,
    );
    expect(container.textContent).toBe(
      'Values as of F(2026-11-27T06:00:00.000Z); newer readings carried no values',
    );
    expect(container.querySelector('time')?.getAttribute('datetime')).toBe(
      '2026-11-27T06:00:00.000Z',
    );
    rerender(<ValuesAsOf ts={null} valuesTs="2026-11-27T06:00:00.000Z" format={() => null} />);
    expect(container.querySelector('time')?.textContent).toBe('2026-11-27T06:00:00.000Z');
  });
});

describe('energy page at 1440 and 390 px (Q93)', () => {
  const VALUES_TS = iso(3 * DAY);
  const assets = (): EnergyValues[] => [
    // Fresh last seen, 3-day-old values.
    {
      ...energyAsset(1, 'DG-carried', 'diesel_generator', 'running', [watt(312.5)], 30),
      valuesTs: VALUES_TS,
    },
    // Values from the newest reading: no extra line.
    (() => {
      const a = energyAsset(2, 'DG-current', 'diesel_generator', 'running', [watt(10)], 30);
      return { ...a, valuesTs: a.ts };
    })(),
    // Last seen 2 days ago (stale and offline), values 3 days old.
    {
      ...energyAsset(3, 'DG-offline', 'diesel_generator', 'stopped', [watt(0)], 2 * 86_400),
      valuesTs: VALUES_TS,
    },
  ];
  const group = async () =>
    (await screen.findByRole('heading', { name: /DG Set/ })).closest('section') as HTMLElement;
  /** The table row (1440) or the card (390) of one asset. */
  const entry = (region: HTMLElement, name: string) => {
    const link = within(region).getByRole('link', { name: new RegExp(name) });
    return (link.closest('tr') ?? link.closest('li')) as HTMLElement;
  };

  for (const width of [1440, 390]) {
    it(`${width} px: values time only where it differs; Stale/Offline from ts; a reported 0 stays 0`, async () => {
      setWidth(width);
      serveEnergyData(assets());
      renderEnergy();
      const region = await group();
      expect(within(region).queryByRole('table') === null).toBe(width < 1000);

      const carried = entry(region, 'DG-carried');
      expect(within(carried).getByText('312.5 kW')).toBeInTheDocument();
      expect(within(carried).getByText(/^Values as of/)).toBeInTheDocument();
      expect(carried.querySelector(`time[datetime="${VALUES_TS}"]`)).not.toBeNull();
      expect(within(carried).queryByText('Stale')).toBeNull();

      const current = entry(region, 'DG-current');
      expect(within(current).queryByText(/^Values as of/)).toBeNull();

      const offline = entry(region, 'DG-offline');
      expect(within(offline).getByText(FRESHNESS_LABELS.offline)).toBeInTheDocument();
      expect(within(offline).getByText(/^Values as of/)).toBeInTheDocument();
      expect(within(offline).getByText('0 kW')).toBeInTheDocument();
    });
  }
});
