#!/usr/bin/env node
// Usage: node scripts/load-route.mjs <trip-data-dir> [--out file.sql] [--version N]
//
// Stage 4 of docs/runbooks/load-trip-data.md. Reads <dir>/processed/ (route.json, regions.json,
// legs/*.geojson), validates it with the same code the Worker uses, and writes
// <dir>/processed/route-v<version>.sql (or --out) for `wrangler d1 execute DB --local --file`.
// Shared logic comes from worker/route.ts via scripts/ts-bundle.mjs.
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { readProcessed } from './processed-io.mjs';
import { renderStatement } from './route-sql.mjs';
import { importTs } from './ts-bundle.mjs';

const args = process.argv.slice(2);
if (args.some((a) => a === '--env' || a.startsWith('--env='))) {
  console.error('Remote loads are done at a gate; see the gate runbook.');
  process.exit(1);
}
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const [, val] = args.splice(i, 2);
  return val;
};
const out = flag('--out');
const versionArg = flag('--version');
const dir = args[0];
if (!dir || dir.startsWith('--')) {
  console.error('Usage: node scripts/load-route.mjs <trip-data-dir> [--out file.sql] [--version N]');
  process.exit(2);
}

try {
  const { buildRouteStatements } = await importTs('worker/route.ts');

  const processed = join(dir, 'processed');
  const tripData = await readProcessed(dir);

  const now = Math.floor(Date.now() / 1000);
  const version = versionArg ? Number(versionArg) : now;
  if (!Number.isInteger(version) || version < 1) throw new Error('--version must be a positive integer');
  const statements = buildRouteStatements(tripData, version, now);

  const sql = statements.map(renderStatement).join('\n') + '\n';

  const file = resolve(out ?? join(processed, `route-v${version}.sql`));
  await writeFile(file, sql);
  console.log(`Wrote route version ${version} (${statements.length} statements) to ${file}`);
  console.log('Load locally with (local only):');
  console.log(`  npx wrangler d1 execute DB --local --file ${file}`);
} catch (e) {
  console.error(`load-route: ${e.message}`);
  process.exitCode = 1;
}
