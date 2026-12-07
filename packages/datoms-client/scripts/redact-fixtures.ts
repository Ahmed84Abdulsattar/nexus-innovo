// Re-applies the coordinate redaction (L6) to every recorded fixture that carries positions.
// Run: pnpm --filter @nexus/datoms-client fixtures:redact
// Rounds positions to 3 decimals, nulls off-site outliers, removes the positions of withheld
// categories (Car, Bus, Truck: by category id), also in the bulk rows of those assets. Safe to repeat.
// List Sites files get their own redaction (`redactFixtureSites`, D21-06): no category nulling, no median rule.
// It does not change git history: earlier commits still hold the full-precision coordinates (Q55).
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  redactFixtureCoordinates,
  redactFixtureEvents,
  redactFixtureSites,
} from '../src/mapping.js';
import {
  FIXTURES_DIR,
  assetCategoriesIn,
  fixtureRedactionKind,
  withheldAssetIdsIn,
} from './record.js';

const withheldAssetIds = withheldAssetIdsIn(FIXTURES_DIR);
const assetCategoryIds = assetCategoriesIn(FIXTURES_DIR);

for (const name of readdirSync(FIXTURES_DIR).filter((n) => n.endsWith('.json'))) {
  const file = JSON.parse(readFileSync(join(FIXTURES_DIR, name), 'utf8')) as {
    meta?: { synthetic?: unknown; endpoint?: unknown };
    body: unknown;
  };
  if (!file.body || typeof file.body !== 'object') continue;
  const before = JSON.stringify(file.body);
  // Recorded Customer Events go through the events redaction (security review L5, re-check L-f); the synthetic events
  // files are hand-made test cases (a Car `lat` element, position-like text) and stay as written.
  const kind = fixtureRedactionKind(name, file.meta);
  if (kind === 'none') continue;
  // List Sites files (recorded or synthetic) go through their own path (D21-06): rows rebuilt, positions rounded.
  const body =
    kind === 'events'
      ? redactFixtureEvents(file.body, { assetCategoryIds })
      : kind === 'sites'
        ? redactFixtureSites(file.body)
        : redactFixtureCoordinates(file.body, undefined, withheldAssetIds);
  // Files that need no change are left byte for byte as they are (hand-formatted analysis files).
  if (JSON.stringify(body) === before) continue;
  file.body = body;
  writeFileSync(join(FIXTURES_DIR, name), JSON.stringify(file, null, 2) + '\n');
  console.log(`redacted ${name}`);
}
