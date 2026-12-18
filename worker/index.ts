import { handlePing } from "./ingest";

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
    if (request.method === "POST" && url.pathname === "/ping") return handlePing(request, env);
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
