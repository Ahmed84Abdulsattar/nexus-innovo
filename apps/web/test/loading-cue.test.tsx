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

  it('a quick sign-in never shows the screen; a slow one does, then says it is slow', () => {
    vi.useFakeTimers();
    const screenEl = () => document.querySelector('[data-state="signing-in"]');
    const { rerender } = render(<SigningInScreen active={false} />);
    // The live region is there before sign-in starts, so its words are announced when they appear. It has no
    // role: the pages own `status`.
    const status = document.querySelector('[data-signing-in-status]')!;
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(screen.queryByRole('status')).toBeNull();
    expect(status).toHaveTextContent(/^$/);
    rerender(<SigningInScreen active />);
    expect(status).toHaveTextContent('Signing you in…');
    act(() => vi.advanceTimersByTime(CUE_DELAY_MS - 50));
    expect(screenEl()).toBeNull();
    act(() => vi.advanceTimersByTime(100));
    // The screen is what sighted people see; it is hidden from screen readers, so nothing is read twice.
    expect(screenEl()).toHaveAttribute('aria-hidden', 'true');
    act(() => vi.advanceTimersByTime(CUE_SLOW_MS));
    expect(status).toHaveTextContent(/taking longer than usual/);
    rerender(<SigningInScreen active={false} />);
    expect(screenEl()).toBeNull();
    expect(status).toHaveTextContent(/^$/);
  });

  it('LoadingState tells screen readers at once and uses skeletons, never "—"', () => {
    const { container } = render(<LoadingState label="Loading equipment" />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading equipment');
    expect(container.querySelectorAll('[data-skeleton]').length).toBeGreaterThan(0);
    expect(container).not.toHaveTextContent('—');
  });
});
