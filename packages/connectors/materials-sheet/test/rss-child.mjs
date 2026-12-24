// Run by bounds.test.ts in a process of its own, so the peak memory it reports is the parser's and not the
// test runner's. Arguments: the compiled index.js (a file URL), the file to parse, its upload name.
import { readFileSync } from 'node:fs';

const [, , indexUrl, filePath, fileName] = process.argv;
const { parseMaterialsSheet, DEFAULT_MATERIALS_COLUMN_MAP } = await import(indexUrl);
const bytes = new Uint8Array(readFileSync(filePath));

const rssBefore = process.memoryUsage().rss;
const started = performance.now();
const result = await parseMaterialsSheet({
  bytes,
  fileName,
  columnMap: DEFAULT_MATERIALS_COLUMN_MAP,
});
const ms = performance.now() - started;

const MiB = 1024 * 1024;
process.stdout.write(
  JSON.stringify({
    outcome: result.outcome,
    rows: result.outcome === 'parsed' ? result.rows.length : 0,
    rowErrors: result.outcome === 'rejected' ? result.rowErrors.length : 0,
    reason: result.outcome === 'refused' ? result.reason : null,
    ms: Math.round(ms),
    rssBeforeMiB: Math.round(rssBefore / MiB),
    // maxRSS is in KiB: the peak of the whole process, the file and the runtime included.
    maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    heapUsedMiB: Math.round(process.memoryUsage().heapUsed / MiB),
  }),
);
