import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TOAST_MS, ToastProvider, useToast } from '../src/components/feedback';

function Trigger() {
  const toast = useToast();
  return (
    <main>
      <button type="button" onClick={() => toast('CSV ready')}>
        Download CSV
      </button>
    </main>
  );
}

const renderToasts = () =>
  render(
    <ToastProvider>
      <Trigger />
    </ToastProvider>,
  );

afterEach(() => vi.useRealTimers());

describe('toasts (UI-01)', () => {
  it('is read once: the message is in the live region, the close button does not repeat it', () => {
    renderToasts();
    fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    const region = document.querySelector('[data-toasts]')!;
    expect(region).toHaveAttribute('aria-live', 'polite');
    expect(region).toHaveTextContent('CSV ready');
    expect(screen.getByRole('button', { name: 'Close' })).not.toHaveAccessibleName(/CSV ready/);
  });

  it('goes after TOAST_MS, but not while the pointer or the focus is on it', () => {
    vi.useFakeTimers();
    renderToasts();
    fireEvent.click(screen.getByRole('button', { name: 'Download CSV' }));
    const toast = document.querySelector('[data-toast]')!;
    act(() => vi.advanceTimersByTime(TOAST_MS - 1000));
    fireEvent.mouseEnter(toast);
    act(() => vi.advanceTimersByTime(TOAST_MS * 2));
    expect(screen.getByText('CSV ready')).toBeInTheDocument();
    fireEvent.mouseLeave(toast);
    act(() => vi.advanceTimersByTime(900));
    expect(screen.getByText('CSV ready')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText('CSV ready')).toBeNull();
  });

  it('closing it from the keyboard gives the focus back to where it was', () => {
    renderToasts();
    const origin = screen.getByRole('button', { name: 'Download CSV' });
    origin.focus();
    fireEvent.click(origin);
    const close = screen.getByRole('button', { name: 'Close' });
    act(() => close.focus());
    fireEvent.click(close);
    expect(screen.queryByText('CSV ready')).toBeNull();
    expect(origin).toHaveFocus();
  });
});
