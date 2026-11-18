// Re-applies the coordinate redaction (L6) to every recorded fixture that carries positions.
// Run: pnpm --filter @nexus/datoms-client fixtures:redact
// Rounds positions to 3 decimals, nulls off-site outliers, removes vehicle positions. Safe to repeat.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactFixtureCoordinates } from '../src/mapping.js';
import { FIXTURES_DIR } from './record.js';

const FILES = [
  'assets-list-page1.json',
  'assets-list-legacy-22.json',
  'bulk-fleet-page1-run1.json',
  'bulk-fleet-page1-run2.json',
  'bulk-fleet-page1-run3.json',
  'bulk-fleet-page1-run4.json',
  'bulk-latest-id-mode.json',
  'asset-latest-42485.json',
  'asset-latest-33899.json',
  'asset-latest-43514.json',
  'asset-latest-43644.json',
];

for (const name of FILES) {
  const path = join(FIXTURES_DIR, name);
  const file = JSON.parse(readFileSync(path, 'utf8')) as { body: unknown };
  file.body = redactFixtureCoordinates(file.body);
  writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
  console.log(`redacted ${name}`);
}
