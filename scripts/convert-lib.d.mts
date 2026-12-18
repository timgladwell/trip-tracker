// Types for convert-lib.mjs (kept beside it so the TypeScript checker can read them).
export const DEFAULT_TOLERANCE_M: number;
export function parseKml(xml: string): {
  regions: Map<string, { lat: number; lon: number }>;
  legs: Map<string, { lat: number; lon: number }[]>;
};
export function convertTripData(
  dir: string,
  opts?: { toleranceM?: number },
): Promise<{
  legs: { file: string; points: number; inputPoints: number }[];
  regions: number;
}>;
