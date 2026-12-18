// Types for replay-lib.mjs (kept beside it so the TypeScript checker can read them).

export interface GpxPoint {
  lat: number;
  lon: number;
  /** Epoch milliseconds, or null when the trkpt has no <time>. */
  time: number | null;
  motion: string;
}

export interface GpxSegment {
  late: boolean;
  points: GpxPoint[];
}

export interface TrackPoint {
  ms: number;
  lat: number;
  lon: number;
  motion: string;
  /** Metres per second. */
  speed: number;
  late: boolean;
}

export interface OverlandFeature {
  type: 'Feature';
  geometry: { type: 'Point'; coordinates: [number, number] };
  properties: {
    timestamp: string;
    horizontal_accuracy: number;
    speed: number;
    motion: string[];
    device_id: string;
  };
}

export interface OverlandBody {
  locations: OverlandFeature[];
}

export interface ReplayPlan {
  offsetMin: number;
  pointCount: number;
  batches: OverlandBody[];
}

export const DEFAULT_MOTION: string;
export const MIN_STEP_MS: number;
export function haversineM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number;
export function parseOffsetMinutes(iso: string): number;
export function formatOverlandTime(ms: number, offsetMin: number): string;
export function parseGpx(xml: string): GpxSegment[];
export function buildTrack(xml: string, opts: { start: string; speedKmh?: number }): TrackPoint[];
export function toFeature(p: TrackPoint, offsetMin: number): OverlandFeature;
export function planReplay(
  xml: string,
  opts: { start: string; speedKmh?: number; batchSize?: number },
): ReplayPlan;
export function checkReplayUrl(url: string, opts?: { allowRemote?: boolean }): string;
