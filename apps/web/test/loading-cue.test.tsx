import { act, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LoadingState,
  SigningInScreen,
  cuePhaseAt,
  useLoadingCue,
} from '../src/components/feedback';
import { CUE_DELAY_MS, CUE_SLOW_MS } from '../src/styles/motion';

afterEach(() => vi.useRealTimers());

describe('duration thresholds (no flash under 300 ms)', () => {
  it.each([
    [0, 'hidden'],
    [CUE_DELAY_MS - 1, 'hidden'],
    [CUE_DELAY_MS, 'shown'],
    [CUE_SLOW_MS - 1, 'shown'],
    [CUE_SLOW_MS, 'slow'],
  ] as const)('%i ms is %s', (ms, phase) => {
    expect(cuePhaseAt(ms)).toBe(phase);
  });

  it('useLoadingCue follows the time, and is hidden as soon as the work ends', () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(({ active }) => useLoadingCue(active), {
      initialProps: { active: true },
    });
    expect(result.current).toBe('hidden');
    act(() => vi.advanceTimersByTime(CUE_DELAY_MS));
    expect(result.current).toBe('shown');
    act(() => vi.advanceTimersByTime(CUE_SLOW_MS));
    expect(result.current).toBe('slow');
    rerender({ active: false });
    expect(result.current).toBe('hidden');
  });

  it('a quick sign-in never shows "Signing you in…"; a slow one does, then says it is slow', () => {
    vi.useFakeTimers();
    const { rerender } = render(<SigningInScreen active />);
    act(() => vi.advanceTimersByTime(CUE_DELAY_MS - 50));
    expect(screen.queryByText('Signing you in…')).toBeNull();
    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole('status')).toHaveTextContent('Signing you in…');
    act(() => vi.advanceTimersByTime(CUE_SLOW_MS));
    expect(screen.getByText(/taking longer than usual/)).toBeInTheDocument();
    rerender(<SigningInScreen active={false} />);
    expect(screen.queryByText('Signing you in…')).toBeNull();
  });

  it('LoadingState tells screen readers at once and uses skeletons, never "—"', () => {
    const { container } = render(<LoadingState label="Loading equipment" />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading equipment');
    expect(container.querySelectorAll('[data-skeleton]').length).toBeGreaterThan(0);
    expect(container).not.toHaveTextContent('—');
  });
});
