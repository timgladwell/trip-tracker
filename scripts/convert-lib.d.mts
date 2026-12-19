// Types for convert-lib.mjs (kept beside it so the TypeScript checker can read them).
export const DEFAULT_TOLERANCE_M: number;
export const DEFAULT_BOX_KM: number;
type LatLon = { lat: number; lon: number };
export function parseKml(xml: string): {
  stops: (LatLon & { name: string; boxKm?: number })[];
  places: (LatLon & { name: string; boxKm?: number })[];
  directions: { name: string; lines: LatLon[][]; destinations: (LatLon & { name: string })[] }[];
};
export function readTripKml(dir: string): Promise<{ waypoints: string[] }>;
export function convertTripData(
  dir: string,
  opts?: { toleranceM?: number; boxKm?: number },
): Promise<{
  legs: { file: string; points: number; inputPoints: number; via: string[] }[];
  regions: number;
  waypoints: string[];
}>;
