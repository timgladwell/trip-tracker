import { authorized, handlePing } from "./ingest";
import { handleRoute, handleState } from "./public";
import { recomputeChunk } from "./recompute";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  DELAY_SECONDS: string;
  INGEST_TOKEN?: string;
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
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
