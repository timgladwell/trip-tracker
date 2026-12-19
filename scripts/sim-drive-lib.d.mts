// Types for sim-drive-lib.mjs (kept beside it so the TypeScript checker can read them).
import type { OverlandBody } from './replay-lib.mjs';

export interface DriveOpts {
  legN?: number;
  startKm?: number;
  speedKmh?: number;
  fixEverySec?: number;
  sendEverySec?: number;
  offlineAtMin?: number;
  offlineForMin?: number;
  minutes?: number;
  /** 0 = no limit. */
  maxBatch?: number;
}

export interface DriveFix {
  t: number;
  ms: number;
  lat: number;
  lon: number;
  km: number;
  /** Metres per second. */
  speed: number;
}

export interface DriveBatch {
  atS: number;
  from: number;
  to: number;
}

export interface DrivePlan {
  fixes: DriveFix[];
  batches: DriveBatch[];
  endReason: 'minutes' | 'leg-end';
  durationS: number;
  legKm: number;
  maxBatch: number;
}

export interface RunTotals {
  attempts: number;
  failures: number;
  sentFixes: number;
  pending: number;
}

export interface SendRecord {
  sentAt: string;
  label: string;
  fixes: number;
  status: number;
  reply: string;
  ok: boolean;
  body: OverlandBody;
}

export const DEFAULTS: Required<DriveOpts>;
export function loadLeg(dir: string, legN: number): Promise<[number, number][]>;
export function planDrive(coords: [number, number][], opts: DriveOpts, startMs: number): DrivePlan;
export function batchBody(fixes: DriveFix[]): OverlandBody;
export function runDrive(
  plan: DrivePlan,
  deps: {
    send: (body: OverlandBody) => Promise<{ status: number; text: string }>;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    log: (line: string) => void;
    record: (entry: SendRecord) => void | Promise<void>;
    startMs: number;
    finalRetries?: number;
    retryGapMs?: number;
  },
): Promise<RunTotals>;
