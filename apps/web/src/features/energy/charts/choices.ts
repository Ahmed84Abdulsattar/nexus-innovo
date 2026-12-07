import type { EnergyRole, EnergyValues } from '@nexus/shared';
import { unitForHint, type DisplayFormat } from '../../../lib/format-reported';

/**
 * The trend charts of the energy page (S5-08, R-31, R-32) and the energy role each one shows (Q72,
 * Ahmed 2026-12-04). Which parameter is a load and which is a generation is data: the API sends
 * `energyRole` with every energy value (`telemetry.parameter.energy_role` of the asset's own source
 * type), so no parameter key is named here or anywhere in the web (hard rule 3, guarded by
 * `test/no-parameter-keys.test.ts`). A key is offered only when the API returned a number for it
 * with the chart's role, and its name and unit always come from the API (per asset, ADR 0011).
 * Nothing else is charted here: every other value stays in the device card and the data explorer.
 */
export const TREND_CHARTS = [
  { id: 'load', title: 'Load', role: 'load' },
  { id: 'solar', title: 'Solar generation', role: 'generation' },
] as const satisfies readonly { id: string; title: string; role: EnergyRole }[];

export type TrendChartDef = (typeof TREND_CHARTS)[number];

/** At most this many assets are drawn over each other in one chart. Never added up. */
export const MAX_SERIES = 4;

/** One parameter a chart can show: the key, the API's names for it and the assets that report it. */
export interface ParameterChoice {
  key: string;
  /** The display names the API sent for this key, one per source type (ADR 0011), raw key if none. */
  label: string;
  /** Units the API sent for this key (normally one). */
  units: string[];
  /** Energy assets whose last packet carried a number for this key with the role, in the API's order. */
  assets: EnergyValues[];
}

interface Collected {
  names: Set<string>;
  units: Set<string>;
  assets: EnergyValues[];
}

/**
 * The chart's choices from the data: every key the API tagged with `role` in an asset's energy values
 * and that holds a number there, in the order the keys first appear (assets and their values in the
 * API's order), each with the assets that report it. The role is per source type, so an asset counts
 * for a key only when its own value carries the role. A chart with no choice is not drawn.
 */
export function chartChoices(assets: readonly EnergyValues[], role: EnergyRole): ParameterChoice[] {
  const byKey = new Map<string, Collected>();
  for (const asset of assets) {
    for (const value of asset.values) {
      if (value.energyRole !== role || typeof value.value !== 'number') continue;
      const entry = byKey.get(value.key) ?? { names: new Set(), units: new Set(), assets: [] };
      byKey.set(value.key, entry);
      if (entry.assets.includes(asset)) continue;
      entry.names.add(value.displayName ?? value.key);
      // A hinted value (Q84) reads as a time or a duration with its own unit.
      const unit = unitForHint(value.unit, value.displayFormat);
      if (unit) entry.units.add(unit);
      entry.assets.push(asset);
    }
  }
  return [...byKey.entries()].map(([key, entry]) => ({
    key,
    label: [...entry.names].join(' / '),
    units: [...entry.units],
    assets: entry.assets,
  }));
}

/**
 * The asset's own display name, unit and display hint for the key (ADR 0011, Q84); the raw key, no
 * unit and no hint when missing.
 */
export function seriesMeta(
  asset: EnergyValues,
  key: string,
): { name: string; unit: string | null; displayFormat: DisplayFormat | null } {
  const value = asset.values.find((entry) => entry.key === key);
  return {
    name: value?.displayName ?? key,
    unit: value?.unit ?? null,
    displayFormat: value?.displayFormat ?? null,
  };
}
