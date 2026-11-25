// Re-applies the coordinate redaction (L6) to every recorded fixture that carries positions.
// Run: pnpm --filter @nexus/datoms-client fixtures:redact
// Rounds positions to 3 decimals, nulls off-site outliers, removes the positions of withheld
// categories (Car, Bus, Truck: by category id), also in the bulk rows of those assets. Safe to repeat.
// It does not change git history: earlier commits still hold the full-precision coordinates (Q55).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactFixtureCoordinates } from '../src/mapping.js';
import { FIXTURES_DIR, withheldAssetIdsIn } from './record.js';

const withheldAssetIds = withheldAssetIdsIn(FIXTURES_DIR);

for (const name of readdirSync(FIXTURES_DIR).filter((n) => n.endsWith('.json'))) {
  const file = JSON.parse(readFileSync(join(FIXTURES_DIR, name), 'utf8')) as { body: unknown };
  if (!file.body || typeof file.body !== 'object') continue;
  const before = JSON.stringify(file.body);
  const body = redactFixtureCoordinates(file.body, undefined, withheldAssetIds);
  // Files that need no change are left byte for byte as they are (hand-formatted analysis files).
  if (JSON.stringify(body) === before) continue;
  file.body = body;
  writeFileSync(join(FIXTURES_DIR, name), JSON.stringify(file, null, 2) + '\n');
  console.log(`redacted ${name}`);
}
