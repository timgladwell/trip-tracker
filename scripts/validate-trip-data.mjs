#!/usr/bin/env node
// Usage: node scripts/validate-trip-data.mjs <trip-data-dir>
//
// Stage 3 of docs/runbooks/load-trip-data.md. Validates <dir>/processed/ with the Worker's own
// validateTripData, then renders the SQL that load-route would write and checks that every
// statement is under D1's 100,000-byte statement limit. Writes nothing; exits 1 on any problem.
// It also lists the KML's waypoints (destinations in neither Stops nor Places) so a typo in a
// stop name is visible; that list is informational and never fails validation.
import { readTripKml } from './convert-lib.mjs';
import { readProcessed } from './processed-io.mjs';
import { renderStatement } from './route-sql.mjs';
import { importTs } from './ts-bundle.mjs';

// D1 rejects a statement of 100,000 bytes or more; keep it strictly under.
export const D1_STATEMENT_LIMIT = 100_000;

export async function validateTripData(dir) {
  const { validateTripData, buildRouteStatements } = await importTs('worker/route.ts');
  const data = await readProcessed(dir);
  const valid = validateTripData(data);
  const statements = buildRouteStatements(data, 1, 0);
  const sizes = statements.map((s) => Buffer.byteLength(renderStatement(s), 'utf8'));
  const legs = valid.route.legs.map((file, i) => {
    const idx = statements.findIndex((s) => s.sql.startsWith('INSERT INTO route_legs') && s.params[2] === file);
    return { file, points: valid.legCoords[i].length, bytes: sizes[idx] };
  });
  const tooBig = sizes.map((bytes, i) => ({ bytes, sql: statements[i].sql })).filter((s) => s.bytes >= D1_STATEMENT_LIMIT);
  const waypoints = await readTripKml(dir).then((p) => p.waypoints, () => []);
  return { waypoints, legs, statements: statements.length, stops: valid.route.stops.length, regions: valid.regions.length, tooBig };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  if (!dir || process.argv.length !== 3) {
    console.error('Usage: node scripts/validate-trip-data.mjs <trip-data-dir>');
    process.exit(2);
  }
  try {
    const r = await validateTripData(dir);
    console.log(`${r.stops} stops, ${r.legs.length} legs, ${r.regions} regions, ${r.statements} statements`);
    if (r.waypoints.length) console.log(`waypoints (not in Stops or Places, so no region): ${r.waypoints.join('; ')}`);
    for (const l of r.legs) console.log(`  ${l.file}: ${l.points} points, INSERT ${l.bytes} bytes`);
    if (r.tooBig.length) {
      for (const s of r.tooBig) console.error(`statement of ${s.bytes} bytes is over D1's ${D1_STATEMENT_LIMIT}-byte limit: ${s.sql.slice(0, 40)}...`);
      process.exitCode = 1;
    } else {
      console.log('OK');
    }
  } catch (e) {
    console.error(`validate-trip-data: ${e.message}`);
    process.exitCode = 1;
  }
}
