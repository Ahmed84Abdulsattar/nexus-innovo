// Re-applies the coordinate redaction (L6) to every recorded fixture that carries positions.
// Run: pnpm --filter @nexus/datoms-client fixtures:redact
// Rounds positions to 3 decimals, nulls off-site outliers, removes the positions of withheld
// categories (Car, Bus, Truck: by category id), also in the bulk rows of those assets. Safe to repeat.
// It does not change git history: earlier commits still hold the full-precision coordinates (Q55).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURE_WITHHELD_CATEGORY_IDS, redactFixtureCoordinates } from '../src/mapping.js';
import { FIXTURES_DIR } from './record.js';

interface Recorded {
  meta?: unknown;
  body: { data?: unknown };
}

const read = (name: string): Recorded =>
  JSON.parse(readFileSync(join(FIXTURES_DIR, name), 'utf8')) as Recorded;

// Ids of the assets that the recordings' asset lists put in a withheld category.
const withheldAssetIds = new Set<string>();
for (const name of readdirSync(FIXTURES_DIR).filter((n) => n.startsWith('assets-list'))) {
  const rows = read(name).body.data;
  if (!Array.isArray(rows)) continue;
  for (const row of rows as { id?: unknown; category_id?: unknown }[]) {
    if (FIXTURE_WITHHELD_CATEGORY_IDS.has(String(row.category_id ?? ''))) {
      withheldAssetIds.add(String(row.id));
    }
  }
}

for (const name of readdirSync(FIXTURES_DIR).filter((n) => n.endsWith('.json'))) {
  const file = read(name);
  if (!file.body || typeof file.body !== 'object') continue;
  const before = JSON.stringify(file.body);
  const body = redactFixtureCoordinates(file.body);
  // Bulk rows of withheld assets: the position parameters are removed as well.
  if (Array.isArray(body.data)) {
    for (const row of body.data as {
      asset_id?: unknown;
      data?: { parameters?: Record<string, unknown> };
    }[]) {
      const params = row?.data?.parameters;
      if (params && withheldAssetIds.has(String(row.asset_id))) {
        for (const key of ['lat', 'long']) if (key in params) params[key] = null;
      }
    }
  }
  // Files that need no change are left byte for byte as they are (hand-formatted analysis files).
  if (JSON.stringify(body) === before) continue;
  file.body = body as typeof file.body;
  writeFileSync(join(FIXTURES_DIR, name), JSON.stringify(file, null, 2) + '\n');
  console.log(`redacted ${name}`);
}
