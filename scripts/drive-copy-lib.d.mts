// Types for drive-copy-lib.mjs (kept beside it so the TypeScript checker can read them).
export declare const MAX_STATEMENT_BYTES: number;
export declare const MAX_WRITES: number;
export declare class DriveError extends Error {}
export interface D1Result {
  success: boolean;
  results: Record<string, unknown>[];
}
export declare function countSql(cutoff: number): { prod: string; dev: string };
export declare function estimateWrites(counts: { prodFixes: number; devRows: Record<string, number> }): number;
export declare function selectSql(cutoff: number): string;
export declare function firstRow(out: D1Result[]): Record<string, unknown>;
export declare function buildReplaceSql(results: D1Result[]): { sql: string; counts: Record<string, number> };
export declare function fingerprintSql(maxId: number, maxTs: number): string;
export declare function compareFingerprints(
  before: D1Result[],
  after: D1Result[],
): { fixes: number; failed: string[]; warned: string[] };
