// Types for validate-trip-data.mjs (kept beside it so the TypeScript checker can read them).
export const D1_STATEMENT_LIMIT: number;
export function validateTripData(dir: string): Promise<{
  legs: { file: string; points: number; bytes: number }[];
  statements: number;
  stops: number;
  regions: number;
  waypoints: string[];
  tooBig: { bytes: number; sql: string }[];
}>;
