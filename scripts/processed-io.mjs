// Reads <dir>/processed/ into the TripData shape worker/route.ts validates and loads.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function readProcessed(dir) {
  const processed = join(dir, 'processed');
  const readJson = async (p) => {
    try {
      return JSON.parse(await readFile(join(processed, p), 'utf8'));
    } catch (e) {
      throw new Error(`processed/${p}: ${e.message}`);
    }
  };
  const route = await readJson('route.json');
  const regions = await readJson('regions.json');
  const legs = {};
  for (const f of await readdir(join(processed, 'legs')).catch(() => [])) {
    if (f.endsWith('.geojson')) legs[f] = await readJson(join('legs', f));
  }
  return { route, regions, legs };
}
