#!/usr/bin/env node
// Usage: node scripts/load-route.mjs <trip-data-dir> [--out file.sql] [--version N]
//
// Reads route.json, regions.json and legs/*.geojson, validates them with the same code the
// Worker uses, and writes a SQL file for `wrangler d1 execute DB --local --file <file>`.
//
// Sharing logic: worker/route.ts is pure TypeScript with no Workers runtime imports, so we
// bundle it on the fly with esbuild (already installed as a wrangler dependency) instead of
// duplicating validation/statement-building in plain JS.
import { build } from 'esbuild';
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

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

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = await mkdtemp(join(tmpdir(), 'load-route-'));
try {
  const bundle = join(tmp, 'route.mjs');
  await build({
    entryPoints: [join(root, 'worker/route.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: bundle,
    logLevel: 'silent',
  });
  const { buildRouteStatements } = await import(pathToFileURL(bundle).href);

  const readJson = async (p) => JSON.parse(await readFile(join(dir, p), 'utf8'));
  const route = await readJson('route.json');
  const regions = await readJson('regions.json');
  const legs = {};
  for (const f of await readdir(join(dir, 'legs'))) {
    if (f.endsWith('.geojson')) legs[f] = await readJson(join('legs', f));
  }

  const now = Math.floor(Date.now() / 1000);
  const version = versionArg ? Number(versionArg) : now;
  if (!Number.isInteger(version) || version < 1) throw new Error('--version must be a positive integer');
  const statements = buildRouteStatements({ route, regions, legs }, version, now);

  const lit = (v) =>
    v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
  const sql =
    statements
      .map((s) => {
        let i = 0;
        return s.sql.replace(/\?/g, () => lit(s.params[i++])) + ';';
      })
      .join('\n') + '\n';

  const file = resolve(out ?? 'route.sql');
  await writeFile(file, sql);
  console.log(`Wrote route version ${version} (${statements.length} statements) to ${file}`);
  console.log('Load locally with (local only):');
  console.log(`  npx wrangler d1 execute DB --local --file ${file}`);
} catch (e) {
  console.error(`load-route: ${e.message}`);
  process.exitCode = 1;
} finally {
  await rm(tmp, { recursive: true, force: true });
}
