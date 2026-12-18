// Loads shared TypeScript (worker/route.ts, worker/geo.ts) into plain-Node scripts by bundling
// it with esbuild (already installed as a wrangler dependency), so validation, simplification
// and statement-building are the exact code the Worker runs, not a JS copy of it.
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Bundle `entry` (path relative to the repo root) and return its module namespace. */
export async function importTs(entry) {
  const tmp = await mkdtemp(join(tmpdir(), 'trip-ts-'));
  try {
    const outfile = join(tmp, 'bundle.mjs');
    await build({
      entryPoints: [join(root, entry)],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      logLevel: 'silent',
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
