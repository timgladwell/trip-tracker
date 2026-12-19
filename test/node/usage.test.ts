import { describe, expect, it } from "vitest";
import {
  LIMITS,
  buildQueries,
  buildUsage,
  computeWindow,
  lastSentAtOf,
  readDevDatabaseId,
  renderTable,
  summarizeD1,
  summarizeWorkers,
} from "../../scripts/usage-lib.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const reply = (field: string, rows: unknown[]) => ({ data: { viewer: { accounts: [{ [field]: rows }] } }, errors: null });
const workersRun = reply("workersInvocationsAdaptive", [
  { dimensions: { status: "success" }, sum: { requests: 90, errors: 0, subrequests: 90 }, quantiles: { cpuTimeP50: 1000, cpuTimeP99: 3000 } },
  { dimensions: { status: "scriptThrewException" }, sum: { requests: 10, errors: 10, subrequests: 0 }, quantiles: { cpuTimeP50: 2000, cpuTimeP99: 9000 } },
]);
const workersDay = reply("workersInvocationsAdaptive", [
  { dimensions: { status: "success" }, sum: { requests: 1000, errors: 0, subrequests: 0 }, quantiles: { cpuTimeP50: 1, cpuTimeP99: 2 } },
]);
const d1Run = reply("d1AnalyticsAdaptiveGroups", [
  { dimensions: { date: "2026-12-18" }, sum: { readQueries: 50, writeQueries: 100, rowsRead: 4000, rowsWritten: 300 } },
]);
const d1Day = reply("d1AnalyticsAdaptiveGroups", [
  { dimensions: { date: "2026-12-18" }, sum: { readQueries: 60, writeQueries: 110, rowsRead: 500000, rowsWritten: 1000 } },
]);
const window = { from: "2026-12-18T22:07:24.000Z", to: "2026-12-18T23:00:00.000Z" };

describe("computeWindow", () => {
  it("runs from startedAt to the last send plus 2 minutes", () => {
    const w = computeWindow({ startedAt: "2026-12-18T22:07:24Z", lastSentAt: "2026-12-18T22:52:00Z" });
    expect(w).toEqual({ from: "2026-12-18T22:07:24.000Z", to: "2026-12-18T22:54:00.000Z" });
  });
  it("lets --from and --to override", () => {
    const w = computeWindow({ startedAt: "2026-12-18T22:00:00Z", lastSentAt: null, from: "2026-12-18T21:00:00Z", to: "2026-12-18T21:30:00Z" });
    expect(w).toEqual({ from: "2026-12-18T21:00:00.000Z", to: "2026-12-18T21:30:00.000Z" });
  });
  it("explains what is missing", () => {
    expect(() => computeWindow({ startedAt: "2026-12-18T22:00:00Z", lastSentAt: null })).toThrow(/--to/);
    expect(() => computeWindow({ lastSentAt: "2026-12-18T22:00:00Z" })).toThrow(/--from/);
    expect(() => computeWindow({ startedAt: "2026-12-18T22:00:00Z", to: "2026-12-18T21:00:00Z" })).toThrow(/before/);
  });
});

describe("lastSentAtOf", () => {
  it("takes the last entry, skipping blank and damaged lines", () => {
    const j = '{"sentAt":"a"}\n{"sentAt":"2026-12-18T22:50:00Z"}\n\n{broken\n';
    expect(lastSentAtOf(j)).toBe("2026-12-18T22:50:00Z");
    expect(lastSentAtOf("")).toBeNull();
  });
});

describe("readDevDatabaseId", () => {
  it("reads the dev block of the real wrangler.toml, not local or prod", () => {
    const toml = readFileSync(fileURLToPath(new URL("../../wrangler.toml", import.meta.url)), "utf8");
    expect(readDevDatabaseId(toml)).toBe("68f5c5d1-6f46-4efc-bd81-fb1e11d88feb");
  });
  it("returns null when there is no dev block", () => {
    expect(readDevDatabaseId('[[d1_databases]]\ndatabase_id = "x"\n')).toBeNull();
  });
});

describe("buildQueries", () => {
  const qs = buildQueries({ accountId: "acct", script: "trip-tracker-dev", databaseId: "db1", window, now: "2026-12-18T23:30:00.000Z" });
  it("builds four queries with the filters from the spec", () => {
    expect(qs.map((q) => q.name)).toEqual(["workersRun", "workersDay", "d1Run", "d1Day"]);
    expect(qs[0].variables).toEqual({
      accountTag: "acct",
      filter: { scriptName: "trip-tracker-dev", datetime_geq: window.from, datetime_leq: window.to },
    });
    expect(qs[1].variables.filter).toEqual({ datetime_geq: "2026-12-18T00:00:00.000Z", datetime_leq: "2026-12-18T23:30:00.000Z" });
    expect(qs[2].variables.filter).toEqual({ date_geq: "2026-12-18", date_leq: "2026-12-18", databaseId: "db1" });
    expect(qs[3].variables.filter).toEqual({ date_geq: "2026-12-18", date_leq: "2026-12-18" });
  });
  it("selects the fields the summaries read, and never embeds the token or ids in the text", () => {
    expect(qs[0].query).toContain("workersInvocationsAdaptive");
    expect(qs[0].query).toContain("cpuTimeP99");
    expect(qs[2].query).toContain("d1AnalyticsAdaptiveGroups");
    expect(qs[2].query).toContain("rowsWritten");
    expect(qs.every((q) => !q.query.includes("acct"))).toBe(true);
  });
  it("spans two UTC dates for a run across midnight", () => {
    const q = buildQueries({ accountId: "a", script: "s", databaseId: "d", window: { from: "2026-12-18T23:50:00.000Z", to: "2026-12-19T00:20:00.000Z" }, now: "2026-12-19T01:00:00.000Z" });
    expect(q[2].variables.filter).toMatchObject({ date_geq: "2026-12-18", date_leq: "2026-12-19" });
  });
});

describe("summaries", () => {
  it("sums workers rows, weights p50 and takes the worst p99", () => {
    const s = summarizeWorkers(workersRun);
    expect(s).toMatchObject({ requests: 100, errors: 10, subrequests: 90, cpuP99Us: 9000 });
    expect(s.cpuP50Us).toBeCloseTo(1100);
    expect(s.byStatus).toHaveLength(2);
  });
  it("handles an empty result", () => {
    expect(summarizeWorkers(reply("workersInvocationsAdaptive", []))).toMatchObject({ requests: 0, cpuP50Us: null, cpuP99Us: null });
  });
  it("sums D1 rows", () => {
    expect(summarizeD1(d1Run)).toEqual({ readQueries: 50, writeQueries: 100, rowsRead: 4000, rowsWritten: 300, days: ["2026-12-18"] });
  });
  it("throws GraphQL errors verbatim", () => {
    const bad = { data: null, errors: [{ message: 'unknown field "cpuTimeP50"', path: ["viewer"] }] };
    expect(() => summarizeWorkers(bad, "workersRun")).toThrow(/workersRun[\s\S]*unknown field/);
    expect(() => summarizeD1(bad)).toThrow(/unknown field/);
  });
  it("explains an empty accounts list", () => {
    expect(() => summarizeD1({ data: { viewer: { accounts: [] } } })).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
  });
});

describe("buildUsage and renderTable", () => {
  const u = buildUsage({
    responses: { workersRun, workersDay, d1Run, d1Day },
    window,
    script: "trip-tracker-dev",
    databaseId: "db1",
    now: "2026-12-18T23:30:00.000Z",
  });
  it("computes percentages of the free plan limits", () => {
    expect(u.workers.accountRunDays).toEqual({ requests: 1000, pctOfLimit: 1 });
    expect(u.d1.account.pctRowsRead).toBe(10);
    expect(u.d1.account.pctRowsWritten).toBe(1);
    expect(u.limits).toEqual(LIMITS);
    expect(u.queriedAt).toBe("2026-12-18T23:30:00.000Z");
  });
  it("renders a table that says D1 is whole-day", () => {
    const t = renderTable(u);
    expect(t).toContain("requests 100, errors 10, subrequests 90");
    expect(t).toContain("whole UTC day");
    expect(t).toContain("500,000 of 5,000,000 (10%)");
    expect(t).toContain("p99 9.00 ms");
  });
});

describe("run-day window", () => {
  it("counts the account's Worker requests over the run's UTC day, even when queried the next day", () => {
    const qs = buildQueries({
      accountId: "a", script: "s", databaseId: "d",
      window: { from: "2026-12-18T22:07:24.982Z", to: "2026-12-18T22:54:25.163Z" },
      now: "2026-12-19T00:03:03.000Z",
    });
    const day = qs.find((q: { name: string }) => q.name === "workersDay")!.variables.filter;
    expect(day).toEqual({ datetime_geq: "2026-12-18T00:00:00.000Z", datetime_leq: "2026-12-18T23:59:59.999Z" });
  });
});

// Canned replies shaped per cloudflare@7.5.0 telemetry.d.ts (TelemetryQueryResponse.Events).
import { buildLogsRequest, eventsOf, invocationsOf, logsUrl, renderLogs, routeOf, summarizeLogs } from "../../scripts/usage-logs-lib.mjs";

const inv = (id: string, req: string, url: string, cpu: number, wall: number, status = 200) => ({
  $metadata: { id, requestId: req, service: "trip-tracker-dev", statusCode: status },
  dataset: "cloudflare-workers",
  source: { request: { headers: { "cf-connecting-ip": "203.0.113.9" } } },
  timestamp: 1,
  $workers: { cpuTimeMs: cpu, wallTimeMs: wall, eventType: "fetch", outcome: "ok", scriptName: "trip-tracker-dev", requestId: req, event: { request: { url, headers: { secret: "x" }, cf: { colo: "X" } }, response: { status } } },
});
const logLine = (id: string, req: string, message: string) => ({
  $metadata: { id, requestId: req, message },
  dataset: "cloudflare-workers",
  source: message,
  timestamp: 1,
});
const events = [
  inv("1", "r1", "https://x.workers.dev/ping?k=secret", 4, 9),
  logLine("2", "r1", '{"event":"ping","fixes":3}'),
  inv("3", "r2", "https://x.workers.dev/ping", 2, 5),
  logLine("4", "r2", '{"event":"ping","fixes":1}'),
  inv("5", "r3", "https://x.workers.dev/state", 1, 2),
  logLine("6", "r3", '{"event":"state","cache":"hit"}'),
  inv("7", "r4", "https://x.workers.dev/state", 1, 30, 500),
  logLine("8", "r4", '{"event":"state","cache":"miss"}'),
  inv("9", "r5", "https://x.workers.dev/wp-admin/x", 0, 1, 404),
  inv("1", "r1", "https://x.workers.dev/ping", 99, 99), // duplicate id from overlapping pages
  logLine("10", "orphan", '{"event":"ping","fixes":7}'), // no timing: dropped
];

describe("workers logs", () => {
  it("builds the telemetry query request", () => {
    const w = { from: "2026-12-18T22:00:00.000Z", to: "2026-12-18T22:01:00.000Z" };
    const b = buildLogsRequest({ script: "s", window: w, offset: "abc" });
    expect(b).toMatchObject({ view: "events", offset: "abc", timeframe: { from: 1797631200000, to: 1797631260000 } });
    expect(b.parameters.filters).toEqual([{ key: "$metadata.service", operation: "eq", type: "string", value: "s" }]);
    expect("offset" in buildLogsRequest({ script: "s", window: w })).toBe(false);
    expect(logsUrl("a b")).toBe("https://api.cloudflare.com/client/v4/accounts/a%20b/workers/observability/telemetry/query");
  });
  it("reads events with or without the REST envelope, and throws on errors", () => {
    expect(eventsOf({ result: { events: { events: [1] } } })).toEqual([1]);
    expect(eventsOf({ events: { events: [] } })).toEqual([]);
    expect(() => eventsOf({ success: false, errors: [{ message: "bad" }] })).toThrow(/bad/);
    expect(() => eventsOf({ result: {} })).toThrow(/events/);
  });
  it("reduces paths to a closed list of routes", () => {
    expect(routeOf("https://h/ping?x=1")).toBe("/ping");
    expect(routeOf("https://h/route/")).toBe("/route");
    expect(routeOf("https://h/wp-admin")).toBe("other");
    expect(routeOf(undefined)).toBe("unknown");
  });
  it("joins console lines to their invocation and summarises", () => {
    const i = invocationsOf(events);
    expect(i).toHaveLength(5);
    const s = summarizeLogs(i);
    expect(s.routes["/ping"].cpuMs).toEqual({ n: 2, p50: 2, p95: 4, max: 4 });
    expect(s.routes["/state"].wallMs.max).toBe(30);
    expect(s.pingCpuByFixes["3"].max).toBe(4);
    expect(s.pingCpuByFixes["1"].max).toBe(2);
    expect(s.stateCache).toEqual({ hit: 1, miss: 1 });
    expect(s.slowestByWall[0]).toEqual({ route: "/state", status: 500, cpuMs: 1, wallMs: 30 });
    expect(s.slowestByWall).toHaveLength(5);
  });
  it("never carries IPs, headers or cf into the summary or its text", () => {
    const s = summarizeLogs(invocationsOf(events));
    const all = JSON.stringify(s) + renderLogs(s);
    expect(all).not.toMatch(/203\.0\.113|secret|colo|workers\.dev|k=/);
    expect(renderLogs(s)).toContain("/ping");
  });
  it("copes with events that lack the expected fields", () => {
    expect(summarizeLogs(invocationsOf([{}, { $metadata: { requestId: "x" } }])).invocations).toBe(0);
  });
});
