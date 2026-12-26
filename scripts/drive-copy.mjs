#!/usr/bin/env node
// Command line for drive-copy-lib.mjs, used by the copy-prod-drive and
// load-route workflows. It never runs wrangler itself and never prints rows.
//
//   count prod|dev <cutoff>          the query the write guard needs from each
//   guard <prod.json> <dev.json>     prints the estimate; exit 1 if over the cap
//   select <cutoff>                  the SELECTs that read the drive
//   build <in.json> <out.sql>        replacing SQL from their --json output; prints row counts
//   fingerprint <maxId> <maxTs>      the query that sums up the recorded drive
//   compare <before.json> <after.json>
//                                    prints the result; exit 1 if the recorded drive changed
import { readFile, writeFile } from 'node:fs/promises';
import {
  buildReplaceSql,
  compareFingerprints,
  countSql,
  DriveError,
  estimateWrites,
  fingerprintSql,
  firstRow,
  MAX_WRITES,
  selectSql,
} from './drive-copy-lib.mjs';

const [cmd, ...args] = process.argv.slice(2);
const int = (s) => (/^\d+$/.test(s ?? '') ? Number(s) : NaN);
// A JSON parse error quotes its input, which here can be row data.
const readJson = async (file) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new DriveError('could not read a query result as JSON');
  }
};

try {
  if (cmd === 'count' && (args[0] === 'prod' || args[0] === 'dev')) {
    console.log(countSql(int(args[1]))[args[0]]);
  } else if (cmd === 'guard') {
    const prodFixes = firstRow(await readJson(args[0])).fixes;
    const estimate = estimateWrites({ prodFixes, devRows: firstRow(await readJson(args[1])) });
    console.log(`Prod fixes: ${prodFixes}. Estimated rows written: ${estimate}. Cap: ${MAX_WRITES}.`);
    if (estimate > MAX_WRITES) process.exitCode = 1;
  } else if (cmd === 'select') {
    console.log(selectSql(int(args[0])));
  } else if (cmd === 'build') {
    const { sql, counts } = buildReplaceSql(await readJson(args[0]));
    await writeFile(args[1], sql);
    console.log(JSON.stringify(counts));
  } else if (cmd === 'fingerprint') {
    console.log(fingerprintSql(int(args[0]), int(args[1])));
  } else if (cmd === 'compare') {
    const { fixes, failed, warned } = compareFingerprints(await readJson(args[0]), await readJson(args[1]));
    console.log(`Recorded fixes before the load: ${fixes}`);
    for (const t of warned) console.log(`Warning: ${t} differs (a rebuild may fold in late points)`);
    for (const t of failed) console.log(`FAILED: ${t} changed during the load`);
    if (!failed.length) console.log('fine_points and points are unchanged');
    else process.exitCode = 1;
  } else {
    throw new DriveError('usage: drive-copy.mjs count|guard|select|build|fingerprint|compare ...');
  }
} catch (e) {
  // Only our own messages are known to be free of row data.
  console.error(`drive-copy: ${e instanceof DriveError ? e.message : 'unexpected error'}`);
  process.exitCode = 1;
}
