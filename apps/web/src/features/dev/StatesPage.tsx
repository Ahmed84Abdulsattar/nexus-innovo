import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { getHealthLive } from '../../api/health';
import { QueryState, SkeletonText, useLoadingCue, Value } from '../../components/feedback';
import { Crossfade } from '../../components/motion';
import { Button, useBusyAction } from '../../components/ui';

/**
 * UI-01: the loading thresholds with a fake wait (no request): under 300 ms nothing shows, up to 2 s a skeleton,
 * longer adds a message; then the content fades in where the skeleton was.
 */
function LoadingThresholds() {
  const [answered, setAnswered] = useState<number | null>(null);
  const load = useBusyAction(async (ms: number) => {
    setAnswered(null);
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
    setAnswered(ms);
  });
  const phase = useLoadingCue(load.busy);
  return (
    <section aria-labelledby="thresholds-heading" className="space-y-2">
      <h2 id="thresholds-heading" className="text-lg font-medium">
        Loading thresholds
      </h2>
      <div className="flex flex-wrap gap-2">
        {[200, 1000, 3000].map((ms) => (
          <Button key={ms} variant="secondary" busy={load.busy} onClick={() => void load.run(ms)}>
            Answer in {ms / 1000} s
          </Button>
        ))}
      </div>
      <div
        aria-busy={load.busy || undefined}
        className="min-h-20 rounded-md border border-border p-3"
      >
        <Crossfade
          loading={load.busy}
          skeleton={
            <>
              <SkeletonText lines={2} />
              {phase === 'slow' ? (
                <p role="status" className="mt-2 text-sm text-fg-muted">
                  Still loading. This is taking longer than usual.
                </p>
              ) : null}
            </>
          }
        >
          <p className="text-sm">
            {answered === null ? 'Press a button.' : `Answered after ${answered / 1000} s (demo).`}
          </p>
        </Crossfade>
      </div>
    </section>
  );
}

/**
 * Dev-only. Shows loading, empty, error (with retry) and content for a real query through the
 * generated client, using GET /health/live (the only endpoint that exists today). It shows no
 * invented data: tests and e2e force each state by intercepting that request.
 */
export function StatesPage() {
  const query = useQuery({
    queryKey: ['dev', 'health-live'],
    queryFn: async () => (await getHealthLive()) ?? null, // TanStack Query forbids undefined data
  });
  return (
    <main className="mx-auto w-full max-w-3xl min-w-0 space-y-6 p-4 md:p-6">
      <h1 className="text-2xl font-semibold">States</h1>
      <section aria-labelledby="health-heading" className="space-y-2">
        <h2 id="health-heading" className="text-lg font-medium">
          API health
        </h2>
        <QueryState
          query={query}
          loadingLabel="Loading API health"
          emptyMessage="The API answered without a body."
        >
          {(data) => (
            <p>
              Status:{' '}
              <Value value={data.status} updatedAt={new Date(query.dataUpdatedAt).toISOString()} />
            </p>
          )}
        </QueryState>
      </section>
      <section aria-labelledby="missing-heading" className="space-y-2">
        <h2 id="missing-heading" className="text-lg font-medium">
          Missing value
        </h2>
        <p>
          Power: <Value value={null} unit="kW" />
        </p>
      </section>
      <LoadingThresholds />
    </main>
  );
}
