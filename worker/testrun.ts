// Test runs on the dev environment (#66): POST /admin/test-run wipes the
// recorded drive and stamps the start of a new run, so each simulated drive
// (scripts/sim-drive.mjs) is clearly separate. Enabled only where the var
// TEST_RUNS is "on" (wrangler.toml [env.dev] and the vitest bindings); prod and
// the top level never set it, and without it every route here is a 404.
// Route tables are kept: only what a drive produces is deleted. If a migration
// adds a table that a drive fills, add it to WIPED.
import { authorized } from "./ingest";
import type { Env } from "./index";

const WIPED = ["points", "fine_points", "trail_cells", "region_visits", "state"];

export interface TestRun {
  id: string;
  label: string | null;
  started_at: string;
  worker_version: { id: string; tag: string } | null;
  git_sha: string | null;
}

async function current(env: Env): Promise<TestRun | null> {
  const row = await env.DB.prepare("SELECT value FROM state WHERE key='test_run'").first<{ value: string }>();
  return row ? (JSON.parse(row.value) as TestRun) : null;
}

export async function handleTestRun(request: Request, env: Env): Promise<Response> {
  if (env.TEST_RUNS !== "on") return Response.json({ error: "not found" }, { status: 404 });
  if (!authorized(request, env)) return Response.json({ error: "unauthorized" }, { status: 401 });

  if (request.method === "GET") return Response.json(await current(env));

  let label: string | null = null;
  const text = await request.text();
  if (text.trim()) {
    try {
      const body = JSON.parse(text);
      if (typeof body?.label === "string") label = body.label;
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 });
    }
  }

  const startedAt = new Date().toISOString();
  const meta = env.CF_VERSION_METADATA;
  const run: TestRun = {
    id: startedAt,
    label,
    started_at: startedAt,
    worker_version: meta ? { id: meta.id, tag: meta.tag } : null,
    git_sha: env.GIT_SHA || null,
  };
  await env.DB.batch([
    ...WIPED.map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    env.DB.prepare("INSERT INTO state (key, value) VALUES ('test_run', ?)").bind(JSON.stringify(run)),
  ]);
  return Response.json(run);
}
