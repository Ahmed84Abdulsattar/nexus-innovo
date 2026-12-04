import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Freshness } from '../src/components/data/Freshness';
import {
  FRESHNESS_LABELS,
  freshnessCountParts,
  freshnessLabel,
  NO_STATUS_LABEL,
} from '../src/components/data/labels';
import { Missing } from '../src/components/data/Missing';
import { StatusTag } from '../src/components/data/StatusTag';

// The shared freshness look (S7-07, ADR 0013, docs/11 rule 3): one component and one set of labels for
// the project page, the equipment table, the device card, the energy page and the explorer.

// 2026-12-04 12:00 in Dubai (UTC+4).
const NOW = new Date('2026-12-04T08:00:00Z');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('Freshness', () => {
  it('a fresh packet reads "Updated" with its Dubai time and no label or clock', () => {
    const { container } = render(
      <Freshness lastPacketAt="2026-12-04T07:59:20Z" stale={false} offline={false} />,
    );
    expect(container).toHaveTextContent(/Updated\s*11:59/);
    expect(container.querySelector('svg')).toBeNull();
    expect(container.querySelector('[data-freshness="fresh"]')).not.toBeNull();
    expect(container.querySelector('time')).toHaveAttribute('datetime', '2026-12-04T07:59:20.000Z');
  });

  it('a stale packet keeps its time and says "Stale · last data" with a clock', () => {
    const { container } = render(
      <Freshness lastPacketAt="2026-12-04T07:50:00Z" stale offline={false} />,
    );
    expect(screen.getByText(FRESHNESS_LABELS.stale)).toBeInTheDocument();
    expect(container).toHaveTextContent(/Stale\s*·\s*last data\s*11:50/);
    expect(container.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(container.querySelector('[data-stale]')).not.toBeNull();
  });

  it('an offline asset shows the offline label once (not also "Stale"), with the day of the last packet', () => {
    const { container } = render(<Freshness lastPacketAt="2026-10-05T04:28:45Z" stale offline />);
    expect(screen.getByText(FRESHNESS_LABELS.offline)).toBeInTheDocument();
    expect(screen.queryByText(FRESHNESS_LABELS.stale)).toBeNull();
    expect(container).toHaveTextContent(/last data\s*05 Oct,? 08:28/);
    expect(container.querySelector('[data-offline]')).not.toBeNull();
  });

  it('no packet at all is "— No data yet", never a time or a zero', () => {
    const { container } = render(<Freshness lastPacketAt={null} stale={false} offline={false} />);
    expect(container).toHaveTextContent('— No data yet');
    expect(container.querySelector('time')).toBeNull();
    expect(container.textContent).not.toMatch(/\b0\b/);
  });

  it('never sets a colour: freshness is a label, not a status (ADR 0013)', () => {
    const { container } = render(<Freshness lastPacketAt="2026-10-05T04:28:45Z" stale offline />);
    expect(container.querySelector('[style]')).toBeNull();
  });
});

describe('labels', () => {
  it('names the 24 h label for what it measures, never "Offline" (Q78 (b), Ahmed 2026-12-04)', () => {
    expect(FRESHNESS_LABELS.offline).toBe('No data for 24 h');
    render(<Freshness lastPacketAt="2026-10-05T04:28:45Z" stale offline />);
    expect(screen.queryByText(/offline/i)).toBeNull();
  });

  it('picks the label from the API flags only', () => {
    expect(freshnessLabel({ stale: false, offline: false })).toBeNull();
    expect(freshnessLabel({ stale: true, offline: false })).toBe(FRESHNESS_LABELS.stale);
    expect(freshnessLabel({ stale: true, offline: true })).toBe(FRESHNESS_LABELS.offline);
  });

  it('counts only the parts above zero, stale without the offline ones', () => {
    expect(freshnessCountParts({ stale: 3, offline: 1, noData: 0 })).toEqual([
      { key: 'stale', count: 2, label: 'stale' },
      { key: 'offline', count: 1, label: 'no data for 24 h' },
    ]);
    expect(freshnessCountParts({ stale: 0, offline: 0, noData: 0 })).toEqual([]);
  });

  it('keeps a DATOMS status "offline" apart from the Nexus freshness label', () => {
    render(<StatusTag sourceValue="offline" display="off" />);
    // The DATOMS label is shown exactly as reported.
    expect(screen.getByText('offline')).toBeInTheDocument();
    render(<StatusTag sourceValue={null} display="unknown" />);
    expect(screen.getByText(NO_STATUS_LABEL)).toBeInTheDocument();
  });
});

describe('Missing', () => {
  it('is a dash with words for screen readers, and the time when one is known', () => {
    const { container } = render(<Missing at="2026-12-04T07:30:00Z" />);
    expect(container).toHaveTextContent('—');
    expect(container).toHaveTextContent('last seen 11:30');
    expect(screen.getByText(FRESHNESS_LABELS.noData)).toHaveClass('sr-only');
    expect(container.textContent).not.toMatch(/\b0\b/);
  });

  it('shows no time when none is known', () => {
    const { container } = render(<Missing srLabel="Not in the last packet" />);
    expect(container.querySelector('time')).toBeNull();
    expect(screen.getByText('Not in the last packet')).toHaveClass('sr-only');
  });
});
