import { authorized, handlePing } from "./ingest";
import { handleRoute, handleState } from "./public";
import { recomputeChunk } from "./recompute";
import { handleTestRun } from "./testrun";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  DELAY_SECONDS: string;
  INGEST_TOKEN?: string;
  /** "on" enables /admin/test-run; set for dev only. */
  TEST_RUNS?: string;
  /** Commit deployed, passed by deploy.yml; unset locally. */
  GIT_SHA?: string;
  CF_VERSION_METADATA?: { id: string; tag: string; timestamp: string };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (request.method === "GET" && url.pathname === "/state") return handleState(request, env);
    if (request.method === "GET" && url.pathname === "/route") return handleRoute(request, env);
    if (request.method === "POST" && url.pathname === "/ping") return handlePing(request, env);
    if (request.method === "POST" && url.pathname === "/admin/recompute") {
      if (!authorized(request, env)) return Response.json({ error: "unauthorized" }, { status: 401 });
      try {
        return Response.json(await recomputeChunk(env.DB));
      } catch (e) {
        return Response.json({ error: String(e instanceof Error ? e.message : e) }, { status: 409 });
      }
    }
    if (url.pathname === "/admin/test-run" && (request.method === "POST" || request.method === "GET")) {
      return handleTestRun(request, env);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
