// Types for sim-viewers-lib.mjs (kept beside it so the TypeScript checker can read them).

export interface ViewerProfiles {
  tabs?: { count?: number; intervalS?: number };
  reloaders?: { count?: number; minS?: number; maxS?: number };
  newcomers?: { everyS?: number };
  stress?: { count?: number; intervalS?: number };
}

export interface PlannedRequest {
  atMs: number;
  viewer: string;
  profile: string;
  path: string;
}

export interface ViewerEntry {
  t: string;
  viewer: string;
  profile: string;
  path: string;
  status: number;
  ms: number;
  cfCacheStatus: string | null;
  age: number | null;
  lateMs: number;
  error?: string;
}

export interface LatencyStats {
  n: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface ViewersSummary {
  durationMin: number;
  totalRequests: number;
  byProfile: Record<
    string,
    { viewers: number; requests: number; workerRequests: number; requestsPerViewerHour: number; workerRequestsPerViewerHour: number }
  >;
  state: { requests: number; cfCacheStatus: Record<string, number>; hitRate: number | null };
  latencyMs: Record<string, LatencyStats>;
  maxLateMs: number;
  errors: { count: number; examples: { t: string; viewer: string; path: string; status: number; error: string | null }[] };
}

export const PAGE_ASSETS: string[];
export const PAGE_REFRESH_S: number;
export const WORKER_PATHS: string[];
export const DEFAULT_PROFILES: Required<{ [K in keyof ViewerProfiles]: Required<NonNullable<ViewerProfiles[K]>> }>;
export function rng(seed: number): () => number;
export function planViewers(profiles: ViewerProfiles, durationMs: number, seed: number): PlannedRequest[];
export function runViewers(
  plan: PlannedRequest[],
  deps: {
    fetchOne: (path: string) => Promise<{ status: number; cfCacheStatus?: string | null; age?: number | null }>;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    record: (entry: ViewerEntry) => void | Promise<void>;
    startMs: number;
    concurrency?: number;
  },
): Promise<ViewerEntry[]>;
export function percentile(sorted: number[], q: number): number | null;
export function summarize(entries: ViewerEntry[], durationMs: number): ViewersSummary;
export function renderSummary(s: ViewersSummary): string;
