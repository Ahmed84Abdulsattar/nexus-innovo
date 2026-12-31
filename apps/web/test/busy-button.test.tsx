import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button, useBusyAction } from '../src/components/ui';
import { SUCCESS_HOLD_MS } from '../src/styles/motion';

/** A deferred promise the test settles by hand. */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function Harness({
  work,
  showSuccess = false,
}: {
  work: () => Promise<void>;
  showSuccess?: boolean;
}) {
  const action = useBusyAction(work, { showSuccess });
  return (
    <>
      <Button
        status={action.status}
        busyLabel="Saving…"
        successLabel={showSuccess ? 'Saved' : undefined}
        onClick={() => void action.run()}
      >
        Save
      </Button>
      {action.status === 'error' ? <p role="alert">{(action.error as Error).message}</p> : null}
    </>
  );
}

afterEach(() => vi.useRealTimers());

describe('busy button (useBusyAction + Button status)', () => {
  it('a double click starts the work once', async () => {
    const gate = deferred();
    const work = vi.fn(() => gate.promise);
    const user = userEvent.setup();
    render(<Harness work={work} />);
    await user.dblClick(screen.getByRole('button', { name: 'Save' }));
    // Two clicks in the same task, before React renders "busy": the ref guard still holds.
    fireEvent.click(screen.getByRole('button'));
    fireEvent.click(screen.getByRole('button'));
    expect(work).toHaveBeenCalledTimes(1);
    await act(async () => gate.resolve());
  });

  it('is busy while the work runs: spinner, busy label, aria-busy and aria-disabled, focus kept', async () => {
    const gate = deferred();
    const user = userEvent.setup();
    render(<Harness work={() => gate.promise} />);
    const button = screen.getByRole('button', { name: 'Save' });
    await user.click(button);
    expect(button).toHaveAccessibleName('Saving…');
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    // Not `disabled`: a disabled button would drop the keyboard focus.
    expect(button).not.toBeDisabled();
    expect(button).toHaveFocus();
    expect(button.querySelector('[data-spinner]')).not.toBeNull();
    await act(async () => gate.resolve());
  });

  it('re-enables after the work resolves', async () => {
    const gate = deferred();
    const work = vi.fn(() => gate.promise);
    const user = userEvent.setup();
    render(<Harness work={work} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await act(async () => gate.resolve());
    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).not.toHaveAttribute('aria-busy');
    expect(button).not.toHaveAttribute('aria-disabled');
    await user.click(button);
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('re-enables after the work rejects, with the error for the screen to show inline', async () => {
    const gate = deferred();
    const work = vi.fn(() => gate.promise);
    const user = userEvent.setup();
    render(<Harness work={work} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await act(async () => gate.reject(new Error('The server had a problem.')));
    expect(screen.getByRole('alert')).toHaveTextContent('The server had a problem.');
    const button = screen.getByRole('button', { name: 'Save' });
    expect(button).not.toHaveAttribute('aria-disabled');
    await user.click(button);
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('shows the check and "Saved" for 1.5 s after success, then its label again', async () => {
    vi.useFakeTimers();
    let finish = () => {};
    render(
      <Harness
        showSuccess
        work={() =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
        }
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await act(async () => finish());
    expect(screen.getByRole('button')).toHaveAccessibleName('Saved');
    await act(async () => vi.advanceTimersByTime(SUCCESS_HOLD_MS - 10));
    expect(screen.getByRole('button')).toHaveAccessibleName('Saved');
    await act(async () => vi.advanceTimersByTime(20));
    expect(screen.getByRole('button')).toHaveAccessibleName('Save');
  });

  it('stacks every label in one grid cell (CSS only); the hidden ones are out of the text and the name', () => {
    render(
      <Button busyLabel="Preparing the CSV…" successLabel="Downloaded">
        Download CSV
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Download CSV' });
    expect(button).toHaveTextContent(/^Download CSV$/);
    expect(button).toHaveClass('inline-grid');
    const shown = screen.getByText('Download CSV');
    expect(button).toContainElement(shown);
    const reserves = [...button.querySelectorAll('[data-reserve]')];
    expect(
      reserves.map((r) => r.querySelector('[data-label]')?.getAttribute('data-label')),
    ).toEqual(['Preparing the CSV…', 'Downloaded']);
    // Same cell as the label shown, invisible, hidden from screen readers: no style is set by script.
    for (const el of [shown.closest('[data-label-shown]')!, ...reserves]) {
      expect(el).toHaveClass('col-start-1', 'row-start-1');
    }
    for (const r of reserves) {
      expect(r).toHaveAttribute('aria-hidden', 'true');
      expect(r).toHaveClass('invisible');
    }
    expect(button.style.minWidth).toBe('');
  });

  it('keeps the spinner slot from the first render whenever `busy` is passed', () => {
    render(
      <Button busy={false} onClick={() => undefined}>
        Refresh now
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Refresh now' });
    const reserve = button.querySelector('[data-reserve]');
    expect(reserve).not.toBeNull();
    expect(reserve?.querySelector('.size-4')).not.toBeNull();
  });

  it('a disabled reason is shown in words, describes the button, and blocks the click', async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    render(
      <Button disabledReason="Chart a series first." onClick={onClick}>
        Download CSV
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Download CSV' });
    expect(button).toHaveAccessibleDescription('Chart a series first.');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('Chart a series first.')).toBeVisible();
    await user.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('`busy` blocks clicks for work tracked elsewhere (a query refetch)', async () => {
    const onClick = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <Button busy busyLabel="Refreshing…" onClick={onClick}>
        Refresh now
      </Button>,
    );
    await user.click(screen.getByRole('button', { name: 'Refreshing…' }));
    expect(onClick).not.toHaveBeenCalled();
    rerender(
      <Button busy={false} busyLabel="Refreshing…" onClick={onClick}>
        Refresh now
      </Button>,
    );
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('unmounting while busy is quiet: the work ends without a state update or an error', async () => {
    const gate = deferred();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const user = userEvent.setup();
    const { unmount } = render(<Harness work={() => gate.promise} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    unmount();
    await act(async () => gate.resolve());
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('reset lets a running action go: its end changes nothing, and a new run can start', async () => {
    const first = deferred();
    const second = deferred();
    const gates = [first, second];
    const work = vi.fn(() => gates[work.mock.calls.length - 1]!.promise);
    function Resettable() {
      const action = useBusyAction(work);
      return (
        <>
          <Button status={action.status} busyLabel="Saving…" onClick={() => void action.run()}>
            Save
          </Button>
          <button type="button" onClick={action.reset}>
            Reset
          </button>
          <p data-testid="status">{action.status}</p>
        </>
      );
    }
    const user = userEvent.setup();
    render(<Resettable />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByTestId('status')).toHaveTextContent('busy');
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByTestId('status')).toHaveTextContent('idle');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(work).toHaveBeenCalledTimes(2);
    // The first run ends late, with an error: the second run still owns the button.
    await act(async () => first.reject(new Error('late')));
    expect(screen.getByTestId('status')).toHaveTextContent('busy');
    await act(async () => second.resolve());
    expect(screen.getByTestId('status')).toHaveTextContent('idle');
  });
});
