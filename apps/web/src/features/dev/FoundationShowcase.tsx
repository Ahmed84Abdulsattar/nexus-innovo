import { useState } from 'react';
import {
  ChartBusyOverlay,
  InlineSpinner,
  ProgressBar,
  SigningInScreen,
  Skeleton,
  SkeletonText,
  SyncIndicator,
  TopEdgeBar,
  useToast,
} from '../../components/feedback';
import { LiveText } from '../../components/motion';
import { Button, Card, CardTitle, GlassPanel, useBusyAction } from '../../components/ui';

/*
 * Dev-only (UI-01): every new primitive in every state, so a reviewer sees them in one place. All values are demo
 * text, labelled as such; nothing here comes from a source.
 */

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The backdrop of the glass demo: the brightest imagery a panel can float over is white. */
const IMAGERY = {
  background:
    'linear-gradient(120deg, var(--brand-white) 0 45%, var(--brand-sky) 70%, var(--brand-steel) 85%, var(--brand-slate))',
};

function ButtonStates() {
  const save = useBusyAction(() => wait(1200), { showSuccess: true });
  const failing = useBusyAction(async () => {
    await wait(1000);
    throw new Error('The demo action failed on purpose.');
  });
  const [clicks, setClicks] = useState(0);
  const counted = useBusyAction(async () => {
    setClicks((n) => n + 1);
    await wait(1500);
  });
  return (
    <Card aria-labelledby="ui01-buttons">
      <CardTitle id="ui01-buttons">Button states</CardTitle>
      <p className="mb-3 text-sm text-fg-muted">
        Hover, focus (Tab to a button) and pressed are live on every button. Busy ignores repeated
        clicks and keeps its width; it is ready again when the work ends.
      </p>
      <div className="flex flex-wrap items-start gap-2">
        <Button>Default</Button>
        <Button variant="secondary" busy busyLabel="Saving…">
          Save
        </Button>
        <Button variant="secondary" status="success" successLabel="Saved">
          Save
        </Button>
        <Button variant="secondary" disabledReason="Chart a series first (demo reason).">
          Download CSV
        </Button>
        <Button disabled>Disabled</Button>
      </div>
      <h3 className="mt-4 mb-2 text-xs font-medium tracking-wide text-fg-muted uppercase">
        Try them
      </h3>
      <div className="flex flex-wrap items-start gap-2">
        <Button
          status={save.status}
          busyLabel="Saving…"
          successLabel="Saved"
          onClick={() => void save.run()}
        >
          Save (succeeds)
        </Button>
        <div className="space-y-1">
          <Button
            variant="secondary"
            status={failing.status}
            busyLabel="Sending…"
            onClick={() => void failing.run()}
          >
            Send (fails)
          </Button>
          {failing.status === 'error' ? (
            <p role="alert" className="text-sm text-error">
              {(failing.error as Error).message} Try again.
            </p>
          ) : null}
        </div>
        <div className="space-y-1">
          <Button
            variant="secondary"
            status={counted.status}
            busyLabel="Working…"
            onClick={() => void counted.run()}
          >
            Double-click me
          </Button>
          <p className="text-sm text-fg-muted">Started {clicks} times</p>
        </div>
      </div>
    </Card>
  );
}

function GlassAndGlow() {
  return (
    <Card aria-labelledby="ui01-glass">
      <CardTitle id="ui01-glass">Glass and glow</CardTitle>
      <p className="mb-3 text-sm text-fg-muted">
        Glass is for panels over the map only: 78% over the 2D map, 88% over satellite and 3D. Text
        on it is the main or the secondary text colour, never the muted one. Glow is for hover and
        keyboard focus only, never for a status or a selection.
      </p>
      <div className="relative overflow-hidden rounded-lg p-6" style={IMAGERY}>
        <div className="grid gap-4 sm:grid-cols-2">
          <GlassPanel
            as="section"
            aria-label="Glass over the 2D map (demo)"
            over="basemap"
            className="p-4"
          >
            <h3 className="font-semibold">Over the 2D map</h3>
            <p className="mt-1 text-sm text-fg-secondary">Secondary text on glass (demo).</p>
          </GlassPanel>
          <GlassPanel
            as="section"
            aria-label="Glass over imagery (demo)"
            over="imagery"
            className="p-4"
          >
            <h3 className="font-semibold">Over satellite and 3D</h3>
            <p className="mt-1 text-sm text-fg-secondary">The denser tint, over white (demo).</p>
          </GlassPanel>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap gap-3">
        <span className="inline-flex min-h-11 items-center rounded-md border border-border px-3 text-sm glow-soft">
          glow-soft (hover here)
        </span>
        <Button variant="secondary" className="glow-focus">
          glow-focus (Tab here)
        </Button>
      </div>
      <h3 className="title-tick mt-4 mb-2 text-xs font-medium tracking-wide text-fg-muted uppercase">
        Light layer (demo)
      </h3>
      <p className="mb-3 text-sm text-fg-muted">
        A neon tick before box titles, edge light on glass, the sweep on skeletons and on a busy
        primary button, and a hover wash on rows and cards. Off with forced colours or reduced
        transparency; sweeps stop with reduced motion.
      </p>
      <button
        type="button"
        className="card-interactive mb-4 flex min-h-11 w-full items-center rounded-lg border border-border bg-surface px-3 text-left text-sm"
      >
        Card that opens something (demo)
      </button>
      <ul
        aria-label="Rows (demo)"
        className="divide-y divide-border rounded-md border border-border"
      >
        {['Row (demo)', 'Selected row (demo)'].map((label, index) => (
          <li key={label}>
            <button
              type="button"
              aria-pressed={index === 1}
              className="row-interactive flex min-h-11 w-full items-center px-3 text-left text-sm"
            >
              {label}
            </button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

const DEMO_READINGS = ['412.5 kW', '415.1 kW', '409.8 kW'] as const;

function Motion() {
  const [reading, setReading] = useState(0);
  return (
    <Card aria-labelledby="ui01-motion">
      <CardTitle id="ui01-motion">Motion</CardTitle>
      <p className="mb-3 text-sm text-fg-muted">
        Pages rise in as they open and settle back on Back. A value that changes on refresh fades in
        with a brief neutral highlight; it never counts up. With reduced motion nothing moves.
      </p>
      <div className="flex flex-wrap items-center gap-4">
        <p className="text-2xl font-semibold">
          <LiveText>{DEMO_READINGS[reading] ?? ''}</LiveText>
        </p>
        <Button variant="secondary" onClick={() => setReading((n) => (n + 1) % 3)}>
          New reading (demo)
        </Button>
      </div>
    </Card>
  );
}

function Loading() {
  const toast = useToast();
  const [syncing, setSyncing] = useState(true);
  const [signingIn, setSigningIn] = useState(false);
  const showSignIn = useBusyAction(async () => {
    setSigningIn(true);
    await wait(3000);
    setSigningIn(false);
  });
  return (
    <Card aria-labelledby="ui01-loading">
      <CardTitle id="ui01-loading">Loading cues</CardTitle>
      <p className="mb-3 text-sm text-fg-muted">
        Nothing under 300 ms; a spinner or skeleton up to 2 s; longer adds progress and a message.
        “—” is never a loading placeholder: it means the source sent nothing.
      </p>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-3">
          <h3 className="text-sm font-medium">Skeleton</h3>
          <SkeletonText />
          <p className="text-sm">
            Inline: <Skeleton inline className="w-16" />
          </p>
        </div>
        <div className="space-y-3">
          <h3 className="text-sm font-medium">Spinner and sync</h3>
          <InlineSpinner label="Loading equipment (demo)" />
          <div className="flex flex-wrap items-center gap-3">
            <SyncIndicator syncing={syncing} updatedAt={Date.UTC(2026, 11, 31, 6, 32)} />
            <Button variant="ghost" onClick={() => setSyncing((s) => !s)}>
              {syncing ? 'Stop the sync (demo)' : 'Start the sync (demo)'}
            </Button>
          </div>
        </div>
        <div className="space-y-3">
          <h3 className="text-sm font-medium">Progress</h3>
          <ProgressBar value={3} max={10} label="Loading energy assets (demo)" />
          <div className="relative h-16 overflow-hidden rounded-md border border-border bg-surface">
            <TopEdgeBar active label="Loading the map (demo)" />
            <p className="p-3 text-sm text-fg-muted">Map box with the top-edge bar</p>
          </div>
        </div>
        <div className="space-y-3">
          <h3 className="text-sm font-medium">Chart being redrawn</h3>
          <ChartBusyOverlay busy label="Updating the chart (demo)…">
            <div className="h-28 rounded-md border border-border bg-surface p-3 text-sm text-fg-muted">
              The previous chart stays, dimmed.
            </div>
          </ChartBusyOverlay>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => toast('CSV ready')}>
          Show the “CSV ready” toast
        </Button>
        <Button
          variant="secondary"
          status={showSignIn.status}
          busyLabel="Showing…"
          onClick={() => void showSignIn.run()}
        >
          Show “Signing you in…” for 3 s
        </Button>
      </div>
      <SigningInScreen active={signingIn} />
    </Card>
  );
}

/** The UI-01 cards of the components page. */
export function FoundationShowcase() {
  return (
    <>
      <ButtonStates />
      <GlassAndGlow />
      <Motion />
      <Loading />
    </>
  );
}
