import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog, SidePanel } from '../src/components/ui';

/** Focus after a ConfirmDialog closes: to its opener, else to the page; never to `<body>`. */
function Page({ after }: { after: 'stays' | 'is disabled' | 'is gone' }) {
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <main>
      {done && after === 'is gone' ? null : (
        <button disabled={done && after === 'is disabled'} onClick={() => setOpen(true)}>
          Remove
        </button>
      )}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Remove it?"
        description="It goes."
        confirmLabel="Yes"
        onConfirm={() => {
          setDone(true);
          setOpen(false);
        }}
      />
    </main>
  );
}

/** The same page content inside an open drawer, which the confirmed change may close too. */
function Drawer({ closes }: { closes: boolean }) {
  const [drawer, setDrawer] = useState(true);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <main>
      <SidePanel open={drawer} onOpenChange={setDrawer} title="Person">
        {done ? <p>Nothing left.</p> : <button onClick={() => setOpen(true)}>Remove</button>}
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title="Remove it?"
          description="It goes."
          confirmLabel="Yes"
          onConfirm={() => {
            setDone(true);
            setOpen(false);
            if (closes) setDrawer(false);
          }}
        />
      </SidePanel>
    </main>
  );
}

describe('focus after confirming, with a drawer open behind the dialog', () => {
  const confirm = async (closes: boolean) => {
    render(<Drawer closes={closes} />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    // Focus moves one task after closing.
    await new Promise((done) => setTimeout(done, 50));
  };

  it('the opener is gone: the focus stays in the open drawer, also with Tab', async () => {
    await confirm(false);
    const drawer = screen.getByRole('dialog', { name: 'Person' });
    expect(drawer.contains(document.activeElement)).toBe(true);
    await userEvent.tab();
    expect(drawer.contains(document.activeElement)).toBe(true);
  });

  it('the drawer closed too: the focus goes to the page', async () => {
    await confirm(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('main')).toHaveFocus();
  });
});

describe('focus after confirming', () => {
  it.each(['stays', 'is disabled', 'is gone'] as const)('the opener %s', async (after) => {
    render(<Page after={after} />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes' }));
    const target = () =>
      after === 'stays' ? screen.getByRole('button', { name: 'Remove' }) : screen.getByRole('main');
    await waitFor(() => expect(target()).toHaveFocus());
  });

  it('Escape gives it back to the opener', async () => {
    render(<Page after="stays" />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove' })).toHaveFocus());
  });
});

describe('while it waits (Q331)', () => {
  /** A change that answers when the test says so, reported one task late, as a mutation does. */
  function Waiting({ calls, blocked }: { calls: string[]; blocked?: boolean }) {
    const [open, setOpen] = useState(true);
    const [pending, setPending] = useState(false);
    const [refused, setRefused] = useState(false);
    return (
      <main>
        <button
          onClick={() => {
            setPending(false);
            setRefused(true);
          }}
        >
          Refuse
        </button>
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title="Remove it?"
          description="It goes."
          confirmLabel="Yes"
          pending={pending}
          blocked={blocked}
          error={refused ? <p role="alert">Refused</p> : null}
          onConfirm={() => {
            calls.push('sent');
            setRefused(false);
            setTimeout(() => setPending(true));
          }}
        />
      </main>
    );
  }
  const press = (name: string) =>
    act(() => screen.getByRole('button', { name, hidden: true }).click());
  const yes = () => screen.getByRole('button', { name: /Yes|Working/ });

  it('opens on Cancel without scrolling to it', async () => {
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    render(<Waiting calls={[]} />);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    await waitFor(() => expect(cancel).toHaveFocus());
    const first = focus.mock.contexts.indexOf(cancel);
    expect(focus.mock.calls[first]).toEqual([{ preventScroll: true }]);
    focus.mockRestore();
  });

  it('two presses before React reports the wait send once; clicks, Enter, Space and Escape do nothing then', async () => {
    const calls: string[] = [];
    render(<Waiting calls={calls} />);
    act(() => {
      yes().click();
      yes().click();
    });
    await waitFor(() => expect(yes()).toHaveTextContent('Working…'));
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    for (const button of [yes(), cancel]) {
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).toBeEnabled();
      button.focus();
      await userEvent.keyboard('{Enter} {Escape}');
      await userEvent.click(button);
      expect(button).toHaveFocus();
    }
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(calls).toEqual(['sent']);
  });

  it('after a refusal the focus is still on the confirm button, the refusal is scrolled to, and Enter sends again', async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const calls: string[] = [];
    render(<Waiting calls={calls} />);
    await userEvent.click(yes());
    await waitFor(() => expect(yes()).toHaveTextContent('Working…'));
    await press('Refuse');
    expect(yes()).toHaveFocus();
    expect(yes()).not.toHaveAttribute('aria-disabled');
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(scrolled.mock.contexts[0]).toHaveTextContent('Refused');
    await userEvent.keyboard('{Enter}');
    expect(calls).toEqual(['sent', 'sent']);
    // @ts-expect-error jsdom has none, so take it away again.
    delete Element.prototype.scrollIntoView;
  });

  it('blocked: the confirm button keeps its words and does nothing, Cancel closes', async () => {
    const calls: string[] = [];
    render(<Waiting calls={calls} blocked />);
    expect(yes()).toHaveTextContent('Yes');
    expect(yes()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(yes());
    yes().focus();
    await userEvent.keyboard('{Enter} ');
    expect(calls).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});
