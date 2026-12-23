/**
 * SYNTHETIC source answers for the daily fact connectors. Made up for tests: no vendor sent them, and no real
 * site, company, person or vehicle is in them. The real shapes are not known yet (05 section 14, V-10 and V-11);
 * when a vendor sample arrives it goes into that connector's own package, not here.
 */

export interface SyntheticTripsSummaryAnswer {
  timezone: string;
  sites: { site_id: string; site_name?: string }[];
  days: {
    site_id: string;
    date: string;
    updated_at?: string;
    closed?: boolean;
    rows: { vehicle_class?: string; direction?: string; gate?: string; trips: number }[];
  }[];
}

export interface SyntheticTripRecordsAnswer {
  timezone: string;
  site_id: string;
  date: string;
  records: {
    plate: string;
    driver_ref: string;
    vehicle_class?: string;
    direction?: string;
    gate?: string;
  }[];
}

export interface SyntheticAttendanceReportAnswer {
  timezone: string;
  site_id: string;
  date: string;
  generated_at?: string;
  total_present?: number;
  total_hours?: number;
  by_company: { company: string; present: number; hours?: number }[];
  by_trade: { trade: string; present: number; hours?: number }[];
}

export interface SyntheticPunchesAnswer {
  timezone: string;
  site_id: string;
  date: string;
  employees: { code: string; name: string; company?: string; trade?: string }[];
  punches: { code: string; at: string; device: string; trade?: string }[];
}

/** A trips source that reports a summary per site and day (the smallest useful shape). */
export const SYNTHETIC_TRIPS_SUMMARY: SyntheticTripsSummaryAnswer = {
  timezone: 'Asia/Dubai',
  sites: [
    { site_id: 'syn-site-a', site_name: 'Synthetic site A' },
    { site_id: 'syn-site-b', site_name: 'Synthetic site B' },
  ],
  days: [
    {
      site_id: 'syn-site-a',
      date: '2026-01-10',
      updated_at: '2026-01-10T19:55:00Z',
      closed: true,
      rows: [
        { vehicle_class: 'truck', direction: 'in', gate: 'gate-1', trips: 14 },
        { vehicle_class: 'truck', direction: 'out', gate: 'gate-1', trips: 13 },
        { vehicle_class: 'mixer', direction: 'in', gate: 'gate-2', trips: 6 },
      ],
    },
    {
      site_id: 'syn-site-a',
      date: '2026-01-11',
      updated_at: '2026-01-11T08:10:00Z',
      closed: false,
      rows: [{ vehicle_class: 'truck', direction: 'in', gate: 'gate-1', trips: 3 }],
    },
    // A day the source reported as empty: a complete read with no rows, stored as 0, not as a gap.
    {
      site_id: 'syn-site-b',
      date: '2026-01-10',
      updated_at: '2026-01-10T20:00:00Z',
      closed: true,
      rows: [],
    },
  ],
};

/**
 * A trips source that only has single records. `plate` and `driver_ref` are what a real source would send; the
 * connector counts the records in memory and drops both (ADR 0020 decision 10).
 */
export const SYNTHETIC_TRIP_RECORDS: SyntheticTripRecordsAnswer = {
  timezone: 'Asia/Dubai',
  site_id: 'syn-site-a',
  date: '2026-01-12',
  records: [
    {
      plate: 'SYN-0001',
      driver_ref: 'syn-driver-1',
      vehicle_class: 'truck',
      direction: 'in',
      gate: 'gate-1',
    },
    {
      plate: 'SYN-0001',
      driver_ref: 'syn-driver-1',
      vehicle_class: 'truck',
      direction: 'out',
      gate: 'gate-1',
    },
    {
      plate: 'SYN-0002',
      driver_ref: 'syn-driver-2',
      vehicle_class: 'truck',
      direction: 'in',
      gate: 'gate-1',
    },
    {
      plate: 'SYN-0003',
      driver_ref: 'syn-driver-3',
      vehicle_class: 'mixer',
      direction: 'in',
      gate: 'gate-2',
    },
  ],
};

/** A biometric source with a daily attendance report: the distinct total and the groups, as the source counts them. */
export const SYNTHETIC_ATTENDANCE_REPORT: SyntheticAttendanceReportAnswer = {
  timezone: 'Asia/Dubai',
  site_id: 'syn-site-a',
  date: '2026-01-10',
  generated_at: '2026-01-10T18:30:00Z',
  total_present: 5,
  total_hours: 41.5,
  by_company: [
    { company: 'Synthetic Contracting', present: 3, hours: 25.5 },
    { company: 'Synthetic MEP', present: 2, hours: 16 },
  ],
  by_trade: [
    { trade: 'carpenter', present: 2 },
    { trade: 'electrician', present: 2 },
    { trade: 'steel fixer', present: 2 },
  ],
};

/**
 * A biometric source with punches only. The employee codes and names are what a real source would send; the
 * connector counts different people in memory and drops every code, name and punch. One person (`syn-emp-3`)
 * works two trades that day, so the trades add up to more than the distinct total: the total is its own count.
 */
export const SYNTHETIC_PUNCHES: SyntheticPunchesAnswer = {
  timezone: 'Asia/Dubai',
  site_id: 'syn-site-a',
  date: '2026-01-11',
  employees: [
    {
      code: 'syn-emp-1',
      name: 'Synthetic Person One',
      company: 'Synthetic Contracting',
      trade: 'carpenter',
    },
    {
      code: 'syn-emp-2',
      name: 'Synthetic Person Two',
      company: 'Synthetic Contracting',
      trade: 'carpenter',
    },
    {
      code: 'syn-emp-3',
      name: 'Synthetic Person Three',
      company: 'Synthetic MEP',
      trade: 'electrician',
    },
    {
      code: 'syn-emp-4',
      name: 'Synthetic Person Four',
      company: 'Synthetic MEP',
      trade: 'electrician',
    },
  ],
  punches: [
    { code: 'syn-emp-1', at: '2026-01-11T03:01:00Z', device: 'syn-device-1' },
    { code: 'syn-emp-1', at: '2026-01-11T12:02:00Z', device: 'syn-device-1' },
    { code: 'syn-emp-2', at: '2026-01-11T03:05:00Z', device: 'syn-device-1' },
    { code: 'syn-emp-3', at: '2026-01-11T03:07:00Z', device: 'syn-device-2' },
    // The same person, punched under a second trade the same day.
    { code: 'syn-emp-3', at: '2026-01-11T09:00:00Z', device: 'syn-device-2', trade: 'plumber' },
    // An employee code the list does not know: counted in the total, with no company and no trade.
    { code: 'syn-emp-9', at: '2026-01-11T03:09:00Z', device: 'syn-device-2' },
  ],
};
