import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { ConfirmDialog } from '../src/components/ui';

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
