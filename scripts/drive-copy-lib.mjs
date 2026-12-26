// Pure logic for two workflows: copying the recorded drive from prod to dev
// (.github/workflows/copy-prod-drive.yml) and checking that a route load left
// the drive alone (load-route.yml). This repo's Actions output is public and
// the rows include the private 1 km history, so nothing here may put row data
// into a message.
import { lit } from './route-sql.mjs';

/** D1 rejects statements over 100,000 bytes; stay clear of it. */
export const MAX_STATEMENT_BYTES = 90_000;

/** An error whose message is safe to print: it never carries row data. */
export class DriveError extends Error {}

// The tables a drive fills: keep in step with WIPED in worker/testrun.ts, and
// the columns with migrations/. In insert order, fine_points before points
// (foreign key). `tail` keeps only rows at least as old as the cutoff: dev's
// page is public and has no delay.
const TABLES = [
  {
    name: 'fine_points',
    cols: ['id', 'fix_ts', 'fine_lat', 'fine_lon', 'motion'],
    tail: (c) => `WHERE fix_ts <= ${c} ORDER BY id`,
  },
  {
    name: 'points',
    cols: ['id', 'fix_ts', 'cell_lat', 'cell_lon', 'driven_m', 'route_version', 'region', 'route_m', 'remain_m'],
    tail: (c) => `WHERE fix_ts <= ${c} ORDER BY id`,
  },
  {
    name: 'trail_cells',
    cols: ['id', 'first_ts', 'last_ts', 'cell_lat', 'cell_lon'],
    // A run can still be growing; don't reveal how recently.
    select: { last_ts: (c) => `MIN(last_ts, ${c}) AS last_ts` },
    tail: (c) => `WHERE first_ts <= ${c}`,
  },
  { name: 'region_visits', cols: ['region', 'first_ts'], tail: (c) => `WHERE first_ts <= ${c}` },
  { name: 'state', cols: ['key', 'value'], tail: () => '' },
];
const DELETE_ORDER = ['points', 'fine_points', 'trail_cells', 'region_visits', 'state'];

function integer(v, what) {
  if (!Number.isSafeInteger(v) || v < 0) throw new DriveError(`${what} must be a non-negative integer`);
  return v;
}

/**
 * Half of D1 Free's 100,000 rows written a day, assumed shared by dev and prod:
 * going over would fail prod's ingest until 00:00 UTC, so the rest is left for
 * the live drive.
 */
export const MAX_WRITES = 50_000;

/** What estimateWrites needs: prod's fixes to copy, and dev's rows per table. */
export function countSql(cutoff) {
  integer(cutoff, 'cutoff');
  return {
    prod: `SELECT COUNT(*) AS fixes FROM fine_points WHERE fix_ts <= ${cutoff}`,
    dev: `SELECT ${TABLES.map((t) => `(SELECT COUNT(*) FROM ${t.name}) AS ${t.name}`).join(', ')}`,
  };
}

/**
 * Rows written by a rehearsal. An index on a written column adds a row written,
 * so each copied fix costs: fine_points 2 and points 2 (one secondary index
 * each), 1 for the recompute on dev and 1 for the later recompute on prod.
 * Deleting dev's existing rows counts 2 a row, to be conservative. The summary
 * tables and state are far smaller than the fixes and are left to the margin
 * under MAX_WRITES.
 */
export function estimateWrites({ prodFixes, devRows }) {
  integer(prodFixes, 'prodFixes');
  const existing = TABLES.reduce((n, t) => n + integer(devRows?.[t.name], `devRows.${t.name}`), 0);
  return 6 * prodFixes + 2 * existing;
}

/** One command holding a SELECT per table, so D1 runs them as one batch. */
export function selectSql(cutoff) {
  integer(cutoff, 'cutoff');
  return TABLES.map((t) => {
    const cols = t.cols.map((c) => t.select?.[c]?.(cutoff) ?? c).join(', ');
    return `SELECT ${cols} FROM ${t.name} ${t.tail(cutoff)}`.trim();
  }).join('; ');
}

function literal(row, col, table) {
  const v = row[col];
  if (!(v === null || typeof v === 'string' || Number.isFinite(v))) {
    throw new DriveError(`${table}.${col}: missing or unsupported value`);
  }
  return lit(v);
}

/** Multi-row INSERTs, each under MAX_STATEMENT_BYTES including the semicolon. */
function inserts(table, rows) {
  const head = `INSERT INTO ${table.name} (${table.cols.join(', ')}) VALUES `;
  const out = [];
  let tuples = [];
  let bytes = 0;
  const flush = () => {
    if (tuples.length) out.push(`${head}${tuples.join(',')};`);
    tuples = [];
  };
  for (const row of rows) {
    const tuple = `(${table.cols.map((c) => literal(row, c, table.name)).join(',')})`;
    const size = Buffer.byteLength(tuple) + 1; // the comma, or the final semicolon
    if (tuples.length && bytes + size > MAX_STATEMENT_BYTES) flush();
    if (!tuples.length) bytes = Buffer.byteLength(head);
    if (bytes + size > MAX_STATEMENT_BYTES) throw new DriveError(`${table.name}: one row exceeds the statement limit`);
    tuples.push(tuple);
    bytes += size;
  }
  flush();
  return out;
}

/** The first row of the first result in `wrangler d1 execute --json` output. */
export function firstRow(out) {
  const r = out?.[0];
  if (r?.success !== true || !r.results?.[0]) throw new DriveError('query returned no result');
  return r.results[0];
}

/**
 * `results` is `wrangler d1 execute --json` output for selectSql. Returns the
 * SQL that replaces the drive tables, and the row count of each.
 */
export function buildReplaceSql(results) {
  if (
    !Array.isArray(results) ||
    results.length !== TABLES.length ||
    !results.every((r) => r?.success === true && Array.isArray(r.results))
  ) {
    throw new DriveError(`expected ${TABLES.length} successful results`);
  }
  const counts = Object.fromEntries(TABLES.map((t, i) => [t.name, results[i].results.length]));
  // An empty read means something is wrong; don't wipe the target for it.
  if (!counts.fine_points || !counts.points) throw new DriveError('fine_points or points is empty');
  const statements = [
    ...DELETE_ORDER.map((t) => `DELETE FROM ${t};`),
    ...TABLES.flatMap((t, i) => inserts(t, results[i].results)),
  ];
  return { sql: statements.join('\n') + '\n', counts };
}

/**
 * One row summing up the drive as recorded up to fine_points id `maxId` and time
 * `maxTs`, so rows that arrive during a route load don't count. Only columns a
 * route load must not change: not the route fields recompute rewrites. Sums run
 * over ordered subqueries so floating-point totals are repeatable.
 */
export function fingerprintSql(maxId, maxTs) {
  integer(maxId, 'maxId');
  integer(maxTs, 'maxTs');
  return (
    'SELECT * FROM ' +
    '(SELECT COUNT(*) AS fine_n, SUM(fix_ts) AS fine_ts, TOTAL(fine_lat) AS fine_lat, TOTAL(fine_lon) AS fine_lon ' +
    `FROM (SELECT fix_ts, fine_lat, fine_lon FROM fine_points WHERE id <= ${maxId} ORDER BY id)), ` +
    '(SELECT COUNT(*) AS points_n, SUM(fix_ts) AS points_ts, TOTAL(cell_lat) AS points_lat, ' +
    'TOTAL(cell_lon) AS points_lon, TOTAL(driven_m) AS points_driven ' +
    `FROM (SELECT fix_ts, cell_lat, cell_lon, driven_m FROM points WHERE id <= ${maxId} ORDER BY id)), ` +
    `(SELECT COUNT(*) AS trail_n, SUM(first_ts) AS trail_ts FROM trail_cells WHERE first_ts <= ${maxTs}), ` +
    `(SELECT COUNT(*) AS visits_n, SUM(first_ts) AS visits_ts FROM region_visits WHERE first_ts <= ${maxTs})`
  );
}

/**
 * Compares two `--json` outputs of fingerprintSql. `failed` tables must never
 * change in a route load; `warned` ones may, when a rebuild folds in late points.
 */
export function compareFingerprints(before, after) {
  const a = firstRow(before);
  const b = firstRow(after);
  const differs = (prefix) => Object.keys(a).some((k) => k.startsWith(prefix) && a[k] !== b[k]);
  const pick = (tables) => tables.filter(([, prefix]) => differs(prefix)).map(([name]) => name);
  return {
    fixes: a.fine_n,
    failed: pick([['fine_points', 'fine_'], ['points', 'points_']]),
    warned: pick([['trail_cells', 'trail_'], ['region_visits', 'visits_']]),
  };
}
