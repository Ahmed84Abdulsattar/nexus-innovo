import type { ExplorerQuery } from '@nexus/shared';
import { useExplorerExport } from '../../../api/queries';
import { Button } from '../../../components/ui';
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
 * over a limit) are explained under the button.
 */
export function ExportButton({ body }: { body: ExplorerQuery | undefined }) {
  const exporter = useExplorerExport();
  return (
    <div className="space-y-2">
      <Button
        variant="secondary"
        disabled={body === undefined || exporter.isPending}
        onClick={() => {
          if (!body) return;
          exporter.mutate(body, {
            onSuccess: ({ blob, fileName }) =>
              saveFile(blob, fileName ?? `nexus-explorer-${dubaiDateKey()}.csv`),
          });
        }}
      >
        {exporter.isPending ? 'Preparing the CSV…' : 'Download CSV'}
      </Button>
      {exporter.isSuccess ? (
        <p role="status" className="text-sm text-fg-muted">
          The CSV was downloaded.
        </p>
      ) : null}
      {exporter.isError ? <ExplorerError view={describeExportError(exporter.error)} /> : null}
    </div>
  );
}
