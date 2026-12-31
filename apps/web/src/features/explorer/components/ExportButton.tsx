import type { ExplorerQuery } from '@nexus/shared';
import { useExplorerExport } from '../../../api/queries';
import { useToast } from '../../../components/feedback';
import { Button, useBusyAction } from '../../../components/ui';
import { describeExportError } from '../errors';
import { dubaiDateKey } from '../time';
import { ExplorerError } from './ExplorerError';

/** Saves a Blob as a file through a temporary link (the browser's own download). */
export function saveFile(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * "Download CSV" (`explorer.export`): the same series, range and resolution as the chart, as a CSV
 * the API writes and audits. Refusals (403 flag off, 429 another export running, 503 too slow, 422
 * over a limit) are explained under the button. While the API writes the file the button is busy
 * ("Preparing the CSV…") and a second press starts nothing; when the file is saved a toast says
 * "CSV ready". With no series (or a custom range that is not valid) it says why it cannot be used.
 */
export function ExportButton({ body }: { body: ExplorerQuery | undefined }) {
  const exporter = useExplorerExport();
  const toast = useToast();
  // One export at a time: the ref guard of useBusyAction holds even for two clicks in the same task, before React
  // has rendered the button busy (a double click starts exactly one export).
  const exportCsv = useBusyAction(async (query: ExplorerQuery) => {
    const { blob, fileName } = await exporter.mutateAsync(query);
    saveFile(blob, fileName ?? `nexus-explorer-${dubaiDateKey()}.csv`);
    toast('CSV ready');
  });
  return (
    <div className="space-y-2">
      <Button
        variant="secondary"
        status={exportCsv.status}
        busyLabel="Preparing the CSV…"
        disabledReason={
          body === undefined ? 'Chart a series with a valid range to download it.' : undefined
        }
        onClick={() => {
          if (body) void exportCsv.run(body);
        }}
      >
        Download CSV
      </Button>
      {/* The toast announces it; this line stays for whoever looks here later. */}
      {exporter.isSuccess ? <p className="text-sm text-fg-muted">The CSV was downloaded.</p> : null}
      {exporter.isError ? <ExplorerError view={describeExportError(exporter.error)} /> : null}
    </div>
  );
}
