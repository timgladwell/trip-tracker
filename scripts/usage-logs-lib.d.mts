// Types for usage-logs-lib.mjs (kept beside it so the TypeScript checker can read them).

export interface Window {
  from: string;
  to: string;
}
export interface Invocation {
  route: string;
  status: number | null;
  cpuMs: number;
  wallMs: number | null;
  fixes: number | null;
  cache: string | null;
}
export interface Stats {
  n: number;
  p50: number | null;
  p95: number | null;
  max: number | null;
}
export interface LogsSummary {
  invocations: number;
  routes: Record<string, { cpuMs: Stats; wallMs: Stats }>;
  pingCpuByFixes: Record<string, Stats>;
  stateCache: Record<string, number>;
  slowestByWall: { route: string; status: number | null; cpuMs: number; wallMs: number | null }[];
}

export const ROUTES: string[];
export const PAGE_LIMIT: number;
export const MAX_PAGES: number;
export const SLOWEST: number;
export function logsUrl(accountId: string): string;
export function buildLogsRequest(o: { script: string; window: Window; offset?: string }): Record<string, any>;
export function eventsOf(body: any, name?: string): any[];
export function routeOf(url: unknown): string;
export function invocationsOf(events: any[]): Invocation[];
export function summarizeLogs(invocations: Invocation[]): LogsSummary;
export function renderLogs(l: LogsSummary): string;
