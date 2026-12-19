#!/usr/bin/env node
// Usage: node scripts/convert-trip-data.mjs <trip-data-dir> [--tolerance-m N] [--box-km N]
//
// Stage 2 of docs/runbooks/load-trip-data.md. See scripts/convert-lib.mjs.
import { convertTripData, DEFAULT_BOX_KM, DEFAULT_TOLERANCE_M } from './convert-lib.mjs';

const args = process.argv.slice(2);
const i = args.indexOf('--tolerance-m');
let toleranceM = DEFAULT_TOLERANCE_M;
if (i !== -1) toleranceM = Number(args.splice(i, 2)[1]);
const j = args.indexOf('--box-km');
let boxKm = DEFAULT_BOX_KM;
if (j !== -1) boxKm = Number(args.splice(j, 2)[1]);
const dir = args[0];
if (!dir || dir.startsWith('--') || args.length !== 1) {
  console.error('Usage: node scripts/convert-trip-data.mjs <trip-data-dir> [--tolerance-m N] [--box-km N]');
  process.exit(2);
}
try {
  const r = await convertTripData(dir, { toleranceM, boxKm });
  console.log(`Converted ${r.legs.length} legs and ${r.regions} regions into ${dir}/processed (tolerance ${toleranceM} m, box ${boxKm} km)`);
  if (r.waypoints.length) console.log(`  waypoints (no region, nothing split): ${r.waypoints.join('; ')}`);
  for (const l of r.legs) console.log(`  ${l.file}: ${l.inputPoints} -> ${l.points} points${l.via.length ? `, via ${l.via.join(', ')}` : ''}`);
} catch (e) {
  console.error(`convert-trip-data: ${e.message}`);
  process.exitCode = 1;
}
