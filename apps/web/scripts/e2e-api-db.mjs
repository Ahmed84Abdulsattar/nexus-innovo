// Creates the dedicated database of `pnpm test:e2e:api` (default `nexus_e2e_api`) on the local server when it is
// missing. The e2e run migrates and seeds THIS database, never the developer's own `nexus` database: a branch with
// migrations that are not merged yet must not change a database that other branches also migrate (node-pg-migrate
// refuses an out-of-order history). `pg` is a dependency of the API, so it is resolved from there.
// Usage: node scripts/e2e-api-db.mjs   (reads E2E_DB_ADMIN_URL: a URL to the server's `postgres` database)
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

const NAME = 'nexus_e2e_api';
const adminUrl = process.env.E2E_DB_ADMIN_URL ?? 'postgres://nexus@localhost:5432/postgres';
const url = new URL(adminUrl);
if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
  console.error(`e2e-api-db: refusing ${url.hostname}; the e2e database must be on this machine.`);
  process.exit(1);
}
const requireFromApi = createRequire(path.resolve(process.cwd(), '../api/package.json'));
const { Client } = requireFromApi('pg');
const client = new Client({ connectionString: adminUrl });
try {
  await client.connect();
  const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [NAME]);
  if (found.rowCount === 0) await client.query(`CREATE DATABASE ${NAME}`);
} catch (error) {
  console.error(`e2e-api-db: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
} finally {
  await client.end().catch(() => undefined);
}
