// Renders worker/route.ts statements (SQL with ? placeholders plus params) as literal SQL
// for `wrangler d1 execute --file`. Shared by load-route and validate-trip-data so the size
// the validator checks is the size of the statement that would actually be executed.
// Also used by drive-copy-lib.mjs, so SQL literals are escaped in one place.
export const lit = (v) =>
  v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`;

export function renderStatement(s) {
  let i = 0;
  return s.sql.replace(/\?/g, () => lit(s.params[i++])) + ';';
}
