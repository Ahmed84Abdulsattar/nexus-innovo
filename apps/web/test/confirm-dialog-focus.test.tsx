import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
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
