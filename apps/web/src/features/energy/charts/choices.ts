import type { EnergyValues } from '@nexus/shared';
import { unitForHint, type DisplayFormat } from '../../../lib/format-reported';

/**
 * The trend charts of the energy page (S5-08, R-31, R-32) and the parameter keys each one prefers,
 * in order. They are the R-25 "energy load" and "solar generation" keys of the approved energy list
 * (`docs/proposals/energy-parameters.md`; `docs/scope/api-availability.md` S5-08). The API marks no
 * approved parameter as "load" or "generation" (open question Q72), so this is the one place
 * that names them. A key is offered only when the API returned it among an asset's energy values,
 * and its name and unit always come from the API (per asset, ADR 0011). Nothing else is charted
 * here: every other value stays in the device card and the data explorer.
 */
export const TREND_CHARTS = [
  { id: 'load', title: 'Load', keys: ['watt', 'mt_power'] },
  { id: 'solar', title: 'Solar generation', keys: ['inv_power', 'sol_enrg'] },
] as const satisfies readonly { id: string; title: string; keys: readonly string[] }[];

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
  /** Energy assets whose last packet carried a number for this key, in the API's order. */
  assets: EnergyValues[];
}

/**
 * The chart's choices from the data: for each preferred key, the assets whose approved energy values
 * hold a number for it. A key no asset reports is not offered; a chart with no choice is not drawn.
 */
export function chartChoices(
  assets: readonly EnergyValues[],
  keys: readonly string[],
): ParameterChoice[] {
  return keys.flatMap((key): ParameterChoice[] => {
    const names = new Set<string>();
    const units = new Set<string>();
    const reporting = assets.filter((asset) => {
      const value = asset.values.find((entry) => entry.key === key);
      if (!value || typeof value.value !== 'number') return false;
      names.add(value.displayName ?? key);
      // A hinted value (Q84) reads as a time or a duration with its own unit.
      const unit = unitForHint(value.unit, value.displayFormat);
      if (unit) units.add(unit);
      return true;
    });
    return reporting.length === 0
      ? []
      : [{ key, label: [...names].join(' / '), units: [...units], assets: reporting }];
  });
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
