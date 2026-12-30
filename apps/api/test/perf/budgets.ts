/**
 * P2-36a, stage 1: the network profiles and the budgets the loading measurement holds the site layout reads to.
 * The numbers are those of `docs/proposals/phase2/06-model-loading-performance.md` sections 2.1 to 2.3; a test
 * (`perf-lib.test.ts`) pins them, so a change here is a change of the design.
 *
 * Trimmed by ADR 0026 (Q678): no GLB file, no content route and no ticket, so what is measured is the first view of
 * the site layout that our own API serves (the buildings answer and the zones of one level) and its repeat.
 */

/** A network profile of `06` section 2.1, as the browser's debugging protocol takes it. */
export interface NetworkProfile {
  name: 'office' | 'site_4g' | 'weak_site';
  label: string;
  downloadKbps: number;
  uploadKbps: number;
  roundTripMs: number;
  /** The processor slow-down that stands in for a mid-range tablet (`06` section 8.1). */
  cpuSlowdown: number;
  /** Gated, or only reported. */
  gated: boolean;
}

export const PROFILES: readonly NetworkProfile[] = [
  {
    name: 'office',
    label: 'Office',
    downloadKbps: 50_000,
    uploadKbps: 10_000,
    roundTripMs: 20,
    cpuSlowdown: 1,
    gated: true,
  },
  {
    name: 'site_4g',
    label: 'Site 4G',
    downloadKbps: 9_000,
    uploadKbps: 1_500,
    roundTripMs: 170,
    cpuSlowdown: 4,
    gated: true,
  },
  {
    name: 'weak_site',
    label: 'Weak site',
    downloadKbps: 1_600,
    uploadKbps: 750,
    roundTripMs: 300,
    cpuSlowdown: 4,
    gated: false,
  },
];

/** "The first picture of anything needs at most 3 MB" (`06` sections 1 and 2.3), bytes on the wire. */
export const FIRST_VIEW_MAX_BYTES = 3_000_000;

/**
 * The API calls of the first view of the site layout: the buildings of the project and the zones of the level the
 * page opens on (docs/11: the web asks the zones per level). Each answer is whole, with no second page.
 */
export const FIRST_VIEW_MAX_API_REQUESTS = 2;

/**
 * Preflights a browser on another origin may add on a cold first view: at most one per address, kept for the
 * `Access-Control-Max-Age` of the API (600 s, security.ts). Within that time a repeat needs none.
 */
export const FIRST_VIEW_MAX_PREFLIGHTS = FIRST_VIEW_MAX_API_REQUESTS;

/**
 * A repeat sends no body: every answer is a 304. What travels is the status line and the headers, so the bytes of
 * one answer on a repeat stay under this (a 304 of the API is about 600 bytes with its security headers).
 */
export const REPEAT_MAX_BYTES_PER_ANSWER = 2_048;

/** Runs per case of the full run (`06` section 8.3). The 95th percentile of 20 is the second-worst run. */
export const FULL_RUNS_PER_CASE = 20;

/** The cache states of a case. */
export type CacheState = 'cold' | 'warm';
