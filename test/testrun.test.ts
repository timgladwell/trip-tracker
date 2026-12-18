import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { type Env } from "../worker/index";

const E = env as unknown as Env;
const call = (method: string, body?: unknown, token: string | null = "test-token", e: Env = E) =>
  worker.fetch(
    new Request("http://x/admin/test-run", {
      method,
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    e,
  );
const count = async (t: string) =>
  (await E.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;

beforeEach(async () => {
  await E.DB.batch([
    E.DB.prepare("DELETE FROM points"),
    E.DB.prepare("DELETE FROM fine_points"),
    E.DB.prepare("DELETE FROM trail_cells"),
    E.DB.prepare("DELETE FROM region_visits"),
    E.DB.prepare("DELETE FROM state"),
    E.DB.prepare("DELETE FROM route_versions"),
    E.DB.prepare("INSERT INTO route_versions (version, loaded_at, active) VALUES (1, 0, 1)"),
    E.DB.prepare("INSERT INTO fine_points (id, fix_ts, fine_lat, fine_lon) VALUES (1, 1, 40, -81)"),
  ]);
});

describe("POST /admin/test-run", () => {
  it("is a 404 when TEST_RUNS is not on, for both methods", async () => {
    const off = { ...E, TEST_RUNS: undefined } as Env;
    expect((await call("POST", {}, "test-token", off)).status).toBe(404);
    expect((await call("GET", undefined, "test-token", off)).status).toBe(404);
  });

  it("is a 401 without the token", async () => {
    expect((await call("POST", {}, null)).status).toBe(401);
    expect((await call("POST", {}, "wrong")).status).toBe(401);
    expect((await call("GET", undefined, null)).status).toBe(401);
  });

  it("clears drive data and state, keeps the route, and records test_run", async () => {
    await E.DB.batch([
      E.DB.prepare("INSERT INTO state (key, value) VALUES ('odometer_m', '5')"),
      E.DB.prepare("INSERT INTO region_visits (region, first_ts) VALUES ('a', 1)"),
    ]);
    const res = await call("POST", { label: "first run" });
    expect(res.status).toBe(200);
    const run = (await res.json()) as any;
    expect(run.label).toBe("first run");
    expect(run.id).toBe(run.started_at);
    expect(run.git_sha).toBeNull();
    for (const t of ["points", "fine_points", "trail_cells", "region_visits"]) expect(await count(t)).toBe(0);
    expect(await count("route_versions")).toBe(1);
    expect(await count("state")).toBe(1);

    const got = await call("GET");
    expect(await got.json()).toEqual(run);
  });

  it("returns git_sha from the GIT_SHA var and a null label without a body", async () => {
    const run = (await (await call("POST", undefined, "test-token", { ...E, GIT_SHA: "abc123" } as Env)).json()) as any;
    expect(run.git_sha).toBe("abc123");
    expect(run.label).toBeNull();
  });

  it("GET returns null before any run", async () => {
    expect(await (await call("GET")).json()).toBeNull();
  });
});
