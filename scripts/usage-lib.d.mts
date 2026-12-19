// Types for usage-lib.mjs (kept beside it so the TypeScript checker can read them).

export interface Window {
  from: string;
  to: string;
}
export interface Query {
  name: 'workersRun' | 'workersDay' | 'd1Run' | 'd1Day';
  query: string;
  variables: Record<string, unknown>;
}
export interface GraphQLResponse {
  data?: any;
  errors?: unknown[] | null;
}
export interface WorkersRow {
  status: string | number;
  requests: number;
  errors: number;
  subrequests: number;
  cpuP50Us: number | null;
  cpuP99Us: number | null;
}
export interface WorkersSummary {
  requests: number;
  errors: number;
  subrequests: number;
  cpuP50Us: number | null;
  cpuP99Us: number | null;
  byStatus: WorkersRow[];
}
export interface D1Summary {
  readQueries: number;
  writeQueries: number;
  rowsRead: number;
  rowsWritten: number;
  days: string[];
}
export interface Limits {
  requestsPerDay: number;
  cpuMsPerRequest: number;
  rowsReadPerDay: number;
  rowsWrittenPerDay: number;
}
export interface Usage {
  queriedAt: string;
  window: Window;
  script: string;
  databaseId: string;
  workers: { run: WorkersSummary; accountRunDays: { requests: number; pctOfLimit: number } };
  d1: {
    note: string;
    database: D1Summary;
    account: D1Summary & { pctRowsRead: number; pctRowsWritten: number };
  };
  limits: Limits;
  logs?: import('./usage-logs-lib.mjs').LogsSummary;
}

export const ENDPOINT: string;
export const LIMITS: Limits;
export const MARGIN_MS: number;
export function computeWindow(o: { startedAt?: string; lastSentAt?: string | null; from?: string; to?: string }): Window;
export function lastSentAtOf(jsonl: string): string | null;
export function utcDate(iso: string): string;
export function readDevDatabaseId(toml: string): string | null;
export function buildQueries(o: { accountId: string; script: string; databaseId: string; window: Window; now: string }): Query[];
export function groupsOf(response: GraphQLResponse, field: string, name?: string): any[];
export function summarizeWorkers(response: GraphQLResponse, name?: string): WorkersSummary;
export function summarizeD1(response: GraphQLResponse, name?: string): D1Summary;
export function buildUsage(o: {
  responses: Record<Query['name'], GraphQLResponse>;
  window: Window;
  script: string;
  databaseId: string;
  now: string;
}): Usage;
export function renderTable(u: Usage): string;
