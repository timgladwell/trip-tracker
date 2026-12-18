import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("scaffold", () => {
  it("serves /healthz", async () => {
    const res = await SELF.fetch("http://x/healthz");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("creates the schema tables", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string }>();
    const names = results.map((r) => r.name);
    for (const t of ["fine_points", "points", "regions", "state"]) {
      expect(names).toContain(t);
    }
  });
});
