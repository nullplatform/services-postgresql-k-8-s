import { describe, expect, test } from "bun:test";
import { type HealthAnswer, type HealthQuery, type HealthTable, fitHealth, readHealth, sessionOf } from "../src/health";
import { createHealthDatabase } from "../src/healthDatabase";
import { DEFAULT_HEALTH_LIMITS, DEFAULT_HEALTH_PERMISSION, HEALTH_LIMITS, HealthConfigError, type HealthLimits, configuredHealth } from "../src/healthSettings";

// The health check's settings and the parts of its answer that need no database; the rest is in
// healthDatabase.test.ts, on a real one.

describe("settings", () => {
  test("with none set: on, the default permission and limits", () => {
    expect(configuredHealth({})).toEqual({ enabled: true, permission: "service:query-explorer:read", limits: { statementTimeoutMs: 3000, lockTimeoutMs: 300, budgetMs: 10000, maxConcurrent: 2, dailyLimit: 500 } });
    // Everyone who sees the link holds this one.
    expect(DEFAULT_HEALTH_PERMISSION).not.toBe("service:link:read");
  });

  test("each limit takes its maximum and nothing past it", () => {
    for (const [key, { name, min, max }] of Object.entries(HEALTH_LIMITS)) {
      expect(configuredHealth({ [name]: String(max) }).limits[key as keyof HealthLimits]).toBe(max);
      expect(configuredHealth({ [name]: String(min) }).limits[key as keyof HealthLimits]).toBe(min);
      for (const value of [String(max + 1), String(min - 1), "", "-1", "1e3", "10s", " 500"]) expect(() => configuredHealth({ [name]: value })).toThrow(new HealthConfigError(`${name} must be an integer between ${min} and ${max}`));
      expect(() => createHealthDatabase({ [key]: max + 1 })).toThrow(HealthConfigError);
    }
    expect(Object.keys(DEFAULT_HEALTH_LIMITS)).toEqual(Object.keys(HEALTH_LIMITS));
  });

  test("the switch and the permission", () => {
    expect(configuredHealth({ SQL_BROWSER_HEALTH: "off" }).enabled).toBe(false);
    for (const value of ["", "false", "OFF"]) expect(() => configuredHealth({ SQL_BROWSER_HEALTH: value })).toThrow(HealthConfigError);
    expect(configuredHealth({ SQL_BROWSER_PERMISSION_HEALTH: "service:database-health:read" }).permission).toBe("service:database-health:read");
    for (const value of ["", " ", "Service:X", "a::b", "a".repeat(61)]) expect(() => configuredHealth({ SQL_BROWSER_PERMISSION_HEALTH: value })).toThrow(HealthConfigError);
  });
});

describe("sessions", () => {
  const row = { pid: 7, usename: "app", own: true, explorer: false, state: "active", state_seconds: 3, state_since: "2026-12-28T15:00:00.123456Z", transaction_seconds: 5, query: "SELECT 'secret'" };

  test("the role's own: its state, and its query without values", () => {
    expect(sessionOf(row)).toEqual({ pid: 7, user: "app", own: true, explorer: false, state: "active", state_seconds: 3, state_since: "2026-12-28T15:00:00.123456Z", transaction_seconds: 5, query: "SELECT ?", query_hidden: false });
    expect(sessionOf({ ...row, query: "" })).toMatchObject({ query: null, query_hidden: false });
    expect(sessionOf({ ...row, query: "SELECT 'a\\' secret" })).toMatchObject({ query: null, query_hidden: true });
  });

  test("another role's says nothing, whatever the database answered", () => {
    expect(sessionOf({ ...row, own: false })).toEqual({ pid: 7, user: "app", own: false, explorer: false, state: null, state_seconds: null, state_since: null, transaction_seconds: null, query: null, query_hidden: true });
  });
});

describe("fitHealth", () => {
  const table = (i: number) => ({ schema: "public", name: `t${i}`, table_bytes: i * 1000, index_bytes: 0 }) as HealthTable;
  const answer = (count: number): HealthAnswer => ({ engine: "postgresql", scope: "full", read_at: "", database: "d", user: "u", own_sessions: "link", locks: { status: "ok", data: { waiting: [], sessions: [], all: [] } }, tables: { status: "ok", data: { total: count, items: Array.from({ length: count }, (_, i) => table(i)) } } });
  const size = (value: HealthAnswer) => Buffer.byteLength(JSON.stringify({ ok: true, data: value }));

  test("what fits is left as it is", () => {
    const whole = answer(10);
    expect(fitHealth(whole, size(whole))).toBe(whole);
  });

  test("past it the smallest tables go, the total stays, and it says it is cut", () => {
    const whole = answer(100);
    const fitted = fitHealth(whole, 3_000);
    expect(size(fitted)).toBeLessThanOrEqual(3_000);
    if (fitted.tables?.status !== "ok") throw new Error("no tables");
    const { items, total } = fitted.tables.data;
    expect([fitted.tables.truncated, total, items[0]!.name]).toEqual([true, 100, "t99"]);
    expect(items.at(-1)!.name).toBe(`t${100 - items.length}`);
    expect(size({ ...fitted, tables: { ...fitted.tables, data: { total, items: [...items, table(1)] } } })).toBeGreaterThan(3_000);
  });
});

describe("the queries", () => {
  /** Runs a full check over canned rows, and keeps what was asked. */
  async function ask(rows: (text: string) => object[]) {
    const asked: string[] = [];
    const query = (async (text: string) => {
      asked.push(text);
      return rows(text);
    }) as HealthQuery;
    const answer = await readHealth({ query, scope: "full", reasonOf: () => "failed", hasTime: () => true, versionNum: 160000 });
    return { answer, asked };
  }

  test("the counters' age never comes from the server's start: a crash clears the counters and keeps it", async () => {
    const { answer, asked } = await ask((text) => (text.includes("counters_since") ? [{ version: "16.4", counters_since: null }] : []));
    expect(asked.join()).not.toContain("pg_postmaster_start_time");
    expect(asked.find((text) => text.includes("counters_since"))).toContain("coalesce(d.stats_reset, (SELECT stats_reset FROM pg_stat_bgwriter))");
    expect(answer.server).toMatchObject({ status: "ok", data: { counters: { since: null, source: null, seen: null } } });
  });

  test("the counters' date says whose it is, and what they saw is asked only when it is not the database's own", async () => {
    const seen = "2026-12-10T08:00:00.000Z";
    const header = (own: boolean) => ask((text) => (text.includes("AS counters_since") ? [{ version: "16.4", counters_since: "2026-11-01T00:00:00.000Z", counters_own: own }] : text.includes("AS seen") ? [{ seen }] : []));
    const server = await header(false);
    expect(server.answer.server).toMatchObject({ data: { counters: { since: "2026-11-01T00:00:00.000Z", source: "server", seen } } });
    const own = await header(true);
    expect(own.answer.server).toMatchObject({ data: { counters: { since: "2026-11-01T00:00:00.000Z", source: "database", seen: null } } });
    expect(own.asked.join()).not.toContain("AS seen");
  });

  test("the list of locks keeps a prepared transaction's, which have no process id", async () => {
    const { asked } = await ask(() => []);
    const locks = asked.find((text) => text.includes("l.locktype IN ('relation', 'tuple')"))!;
    expect(locks).toContain("coalesce(l.pid, 0) AS pid");
    expect(locks).toContain("l.pid IS DISTINCT FROM pg_backend_pid()");
    expect(locks).not.toContain("l.pid <> pg_backend_pid()");
  });
});
