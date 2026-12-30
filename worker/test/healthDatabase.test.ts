import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { resolve } from "node:path";
import pg from "pg";
import { type DatabaseConnection, parseDatabaseUrl } from "../src/connection";
import { DEFINITION_MAX, EXACT_MAX, type HealthAnswer, type HealthTable, INDEXES_MAX, type Section, TABLES_MAX } from "../src/health";
import { type HealthDatabaseOptions, type HealthRequest, createHealthDatabase } from "../src/healthDatabase";
import type { QueryError } from "../src/postgres";
import { ADMIN_DATABASE_URL, db, integration, unreachable } from "./database";

// The health check against a real PostgreSQL. It needs a superuser to build its own database and roles:
// SQL_BROWSER_TEST_HEALTH_DATABASE_URL (dev/test-health.sh sets it, one server per major version), or
// the development database's superuser. The link's role gets what the service's own scripts grant.

const HEALTH_URL = process.env.SQL_BROWSER_TEST_HEALTH_DATABASE_URL;
const suite = (name: string, body: () => void) => (HEALTH_URL ? describe(name, body) : integration(name, body));
const admin: DatabaseConnection | undefined = HEALTH_URL ? parseDatabaseUrl(HEALTH_URL, "SQL_BROWSER_TEST_HEALTH_DATABASE_URL") : unreachable ? undefined : db.admin;

const RUN = randomBytes(4).toString("hex");
const DATABASE = `health_${RUN}`;
const APP = `app_${RUN}`;
const OTHER = `other_${RUN}`;
const PASSWORD = randomBytes(12).toString("hex");
const at = (over: Partial<DatabaseConnection> = {}): DatabaseConnection => ({ ...admin!, database: DATABASE, ...over });
const app = () => at({ user: APP, password: PASSWORD });
const other = () => at({ user: OTHER, password: PASSWORD });

const open: pg.Client[] = [];
async function session(connection: DatabaseConnection): Promise<pg.Client> {
  const client = new pg.Client(connection);
  client.on("error", () => {});
  await client.connect();
  open.push(client);
  return client;
}
async function run<Row extends object = Record<string, unknown>>(connection: DatabaseConnection, ...statements: string[]): Promise<Row[]> {
  const client = new pg.Client(connection);
  // A connection cut in the middle of a statement is also announced here; the statement still rejects.
  client.on("error", () => {});
  await client.connect();
  try {
    let rows: Row[] = [];
    for (const statement of statements) rows = (await client.query(statement)).rows;
    return rows;
  } finally {
    await client.end();
  }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(what: string, holds: () => Promise<boolean>, withinMs = 5_000): Promise<void> {
  for (const end = Date.now() + withinMs; Date.now() < end; await sleep(25)) if (await holds()) return;
  throw new Error(`not within ${withinMs} ms: ${what}`);
}
/** A statement left waiting on a lock; its end is of no interest. */
const start = (client: pg.Client, sql: string) => void client.query(sql).catch(() => {});
const waitingFor = (count: number) => until(`${count} sessions waiting`, async () => (await run<{ n: number }>(at(), `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = '${DATABASE}'`))[0]!.n >= count);
const pidOf = async (client: pg.Client) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;

const check = (scope: "full" | "locks" = "full", options: HealthDatabaseOptions = {}, request: HealthRequest = {}, connection = app()) => createHealthDatabase(options).check(connection, scope, request);
function data<T>(section: Section<T> | undefined): T {
  if (section?.status !== "ok") throw new Error(`the section is ${JSON.stringify(section)}`);
  return section.data;
}
const tableOf = (answer: HealthAnswer, name: string): HealthTable => data(answer.tables).items.find((table) => table.name === name)!;
const refused = async (promise: Promise<unknown>): Promise<QueryError> => promise.then(() => Promise.reject(new Error("it was not refused")), (error) => error);

suite("the health check, on a real database", () => {
  let versionNum = 0;
  const began = Date.now();

  beforeAll(async () => {
    versionNum = (await run<{ v: number }>(admin!, "SELECT current_setting('server_version_num')::int AS v"))[0]!.v;
    await run(admin!, `CREATE DATABASE ${DATABASE}`, ...[APP, OTHER].map((role) => `CREATE USER "${role}" WITH PASSWORD '${PASSWORD}'`));
    await run(
      at(),
      "CREATE TABLE orders (id int PRIMARY KEY, customer int, note text)",
      "INSERT INTO orders SELECT i, i % 100, repeat('x', 50) FROM generate_series(1, 150000) i",
      "CREATE TABLE customers (id int PRIMARY KEY, name text)",
      "INSERT INTO customers SELECT i, 'c' || i FROM generate_series(0, 99) i",
      "ALTER TABLE orders ADD CONSTRAINT orders_customer_fkey FOREIGN KEY (customer) REFERENCES customers (id)",
      "CREATE INDEX orders_note_idx ON orders (note)",
      'CREATE SCHEMA "Sales"',
      'CREATE TABLE "Sales"."Big Orders" (id int)',
      "CREATE MATERIALIZED VIEW totals AS SELECT customer, count(*) FROM orders GROUP BY 1",
      "CREATE TABLE events (at date, kind text) PARTITION BY RANGE (at)",
      "CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
      "CREATE INDEX events_kind_idx ON events (kind)",
      ...[APP, OTHER].flatMap((role) => [
        `GRANT CONNECT ON DATABASE "${DATABASE}" TO "${role}"`,
        `GRANT USAGE, CREATE ON SCHEMA public TO "${role}"`,
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}"`,
      ]),
    );
    // On its own connection: the insert's counts reach the statistics when its session ends.
    await run(at(), "VACUUM ANALYZE orders");
    await run(app(), "CREATE TABLE mine (id int)", "ALTER TABLE mine SET (autovacuum_enabled = false)");
    // Before 15 the figures reach the readers through a file, a moment later.
    await until("the statistics are in", async () => (await run<{ ready: boolean }>(at(), "SELECT last_vacuum IS NOT NULL AND last_analyze IS NOT NULL AND n_live_tup = 150000 AS ready FROM pg_stat_user_tables WHERE relname = 'orders'"))[0]!.ready);
  }, 60_000);

  afterEach(async () => {
    await Promise.all(open.splice(0).map((client) => client.end().catch(() => {})));
    // What a test left waiting ends with its connection; the next one starts from no session at all.
    await run(admin!, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DATABASE}'`);
    await until("no session left", async () => (await run<{ n: number }>(admin!, `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = '${DATABASE}'`))[0]!.n === 0);
  });

  afterAll(async () => {
    if (!admin) return;
    await run(admin, `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`, ...[APP, OTHER].map((role) => `DROP ROLE IF EXISTS "${role}"`));
  }, 30_000);

  test("an index created after the scans: the counters keep them, and the answer names it", async () => {
    const reads = async (n: number) => run(app(), "SET enable_indexscan = off", "SET enable_bitmapscan = off", "SET max_parallel_workers_per_gather = 0", ...Array.from({ length: n }, (_, i) => `SELECT count(*) FROM followed WHERE a = ${i}`));
    const followed = async (ready: (table: HealthTable) => boolean) => {
      let table: HealthTable;
      await until("the scans are counted", async () => ready((table = tableOf(await check(), "followed"))));
      return table!;
    };
    await run(at(), "CREATE TABLE followed (id int PRIMARY KEY, a int)", "INSERT INTO followed SELECT g, g FROM generate_series(1, 500) g", `GRANT SELECT ON followed TO "${APP}"`);
    try {
      await reads(5);
      const before = await followed(({ seq_scans }) => seq_scans >= 5);
      expect(before.newest_index).toMatchObject({ name: "followed_pkey", primary: true });
      await run(at(), "CREATE INDEX CONCURRENTLY followed_a_idx ON followed (a)");
      const after = await followed(({ newest_index }) => newest_index?.name === "followed_a_idx");
      expect(after.newest_index).toEqual({ name: "followed_a_idx", primary: false, scans: 0 });
      expect(after.seq_scans).toBeGreaterThanOrEqual(before.seq_scans);
      if (versionNum >= 160000) expect(after.last_seq_scan).toMatch(/Z$/);
      else expect(after.last_seq_scan).toBeNull();
    } finally {
      await run(at(), "DROP TABLE followed");
    }
  }, 30_000);

  test("everything, on a quiet database", async () => {
    const notes: string[] = [];
    const answer = await check("full", {}, { note: (text) => notes.push(text) });
    expect(answer).toMatchObject({ engine: "postgresql", scope: "full", database: DATABASE, user: APP, own_sessions: "link", locks: { status: "ok", data: { waiting: [], sessions: [] } } });
    expect(Object.values(answer).filter((section) => section?.status === "unavailable")).toEqual([]);

    const server = data(answer.server);
    expect(server).toMatchObject({ version_num: versionNum, replica: false, autovacuum: true, track_counts: true, query_stats: { loaded: false, extension: false } });
    expect(server.version).toMatch(/^\d+\.\d+$/);
    expect(server.connections.used).toBeGreaterThan(0);
    expect(server.connections.max).toBeGreaterThanOrEqual(server.connections.used);
    expect(server.counters.since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    const orders = tableOf(answer, "orders");
    expect(orders).toMatchObject({ schema: "public", kind: "table", partition: false, can_change: false, size_source: "exact", row_estimate: 150000, live_rows: 150000, dead_rows: 0, autovacuum: true });
    expect(orders.last_vacuum).toMatch(/Z$/);
    expect(orders.table_bytes).toBeGreaterThan(10_000_000);
    expect(orders.unindexed_foreign_keys).toEqual([{ columns: ["customer"], references: "public.customers" }]);
    // Small: its foreign keys are not read, and not told as none.
    expect(tableOf(answer, "customers").unindexed_foreign_keys).toBeNull();
    expect(tableOf(answer, "Big Orders")).toMatchObject({ schema: "Sales", size_source: "exact" });
    expect(tableOf(answer, "mine")).toMatchObject({ can_change: true, owner: APP, autovacuum: false, row_estimate: null, last_vacuum: null });
    expect(tableOf(answer, "totals").kind).toBe("materialized_view");
    expect(tableOf(answer, "events_2026").partition).toBe(true);
    expect(data(answer.tables).items.some(({ name }) => name === "events")).toBe(false);

    const indexes = data(answer.indexes).items;
    expect(indexes.find(({ name }) => name === "orders_note_idx")).toMatchObject({ schema: "public", table: "orders", scans: 0, valid: true, enforces: false, partition: false, definition: "CREATE INDEX orders_note_idx ON public.orders USING btree (note)" });
    expect(indexes.find(({ name }) => name === "customers_pkey") ?? { enforces: true }).toMatchObject({ enforces: true });
    expect(indexes.find(({ table }) => table === "events_2026")).toMatchObject({ partition: true, definition: null });
    expect(data(answer.database_size)).toMatchObject({ source: "exact" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^locks ok \d+ ms, server ok .*database_size ok \d+ ms$/);
    expect(notes[0]).not.toMatch(/orders|customers|Sales|app_/);
  });

  test("scope locks reads the locks alone", async () => {
    expect(Object.keys(await check("locks")).sort()).toEqual(["database", "engine", "locks", "own_sessions", "read_at", "scope", "user"]);
  });

  test("a chain of three: who waits for whom, with the values out of the queries", async () => {
    const [first, second, third] = [await session(app()), await session(app()), await session(app())];
    const pids = [await pidOf(first), await pidOf(second), await pidOf(third)] as const;
    await first.query("BEGIN");
    await first.query("UPDATE orders SET note = 'needle-0001' WHERE id = 1");
    await second.query("BEGIN");
    await second.query("UPDATE orders SET note = 'b' WHERE id = 2");
    start(second, "UPDATE orders SET note = 'needle-0002' WHERE id = 1");
    await waitingFor(1);
    start(third, "UPDATE orders SET note = 'needle-0003' WHERE id = 2");
    await waitingFor(2);
    const answer = await check("locks");
    const { waiting, sessions, all } = data(answer.locks);
    expect(waiting.map(({ pid, blocked_by }) => [pid, blocked_by])).toEqual([[pids[1], [pids[0]]], [pids[2], [pids[1]]]]);
    expect(waiting[0]).toMatchObject({ lock: "row", table: "public.orders", mode: "ShareLock", wait_seconds: versionNum >= 140000 ? expect.any(Number) : null });
    const holder = sessions.find(({ pid }) => pid === pids[0])!;
    expect(holder).toMatchObject({ user: APP, own: true, explorer: false, state: "idle in transaction", query: "UPDATE orders SET note = ? WHERE id = ?", query_hidden: false });
    expect(holder.transaction_seconds).toBeGreaterThanOrEqual(0);
    expect(sessions).toHaveLength(3);
    expect(all!.some(({ pid, table, granted }) => pid === pids[0] && table === "public.orders" && granted)).toBe(true);
    expect(JSON.stringify(answer)).not.toContain("needle");
  });

  test("an ALTER TABLE behind several sessions, and the ones behind it", async () => {
    const readers = [await session(app()), await session(other())];
    for (const reader of readers) {
      await reader.query("BEGIN");
      await reader.query("SELECT count(*) FROM customers");
    }
    const migration = await session(at());
    start(migration, "ALTER TABLE customers ADD COLUMN extra int");
    await waitingFor(1);
    const late = await session(app());
    start(late, "SELECT * FROM customers");
    await waitingFor(2);
    const { waiting } = data((await check("locks")).locks);
    const pids = await Promise.all(readers.map(pidOf));
    const blocked = waiting.find(({ mode }) => mode === "AccessExclusiveLock")!;
    expect(blocked).toMatchObject({ lock: "table", table: "public.customers" });
    expect([...blocked.blocked_by].sort()).toEqual([...pids].sort());
    expect(waiting.find(({ mode }) => mode === "AccessShareLock")!.blocked_by).toEqual([blocked.pid]);
  });

  test("another role's session: a pid, a role and its locks, no state and no query", async () => {
    const holder = await session(other());
    await holder.query("BEGIN");
    await holder.query("UPDATE orders SET note = 'needle-0004' WHERE id = 3");
    const waiter = await session(app());
    start(waiter, "DELETE FROM orders WHERE id = 3");
    await waitingFor(1);
    const answer = await check("locks");
    const found = data(answer.locks).sessions.find(({ own }) => !own)!;
    expect(found).toEqual({ pid: await pidOf(holder), user: OTHER, own: false, explorer: false, state: null, state_seconds: null, state_since: null, transaction_seconds: null, query: null, query_hidden: true });
    expect(JSON.stringify(answer)).not.toMatch(/needle|insufficient privilege/);
  });

  test("a prepared transaction that blocks is pid 0", async () => {
    const [{ max }] = await run<{ max: number }>(at(), "SELECT current_setting('max_prepared_transactions')::int AS max") as [{ max: number }];
    if (max === 0) return;
    const name = `held_${RUN}`;
    const client = await session(at());
    await client.query("BEGIN");
    await client.query("UPDATE orders SET note = 'p' WHERE id = 4");
    await client.query(`PREPARE TRANSACTION '${name}'`);
    try {
      const waiter = await session(app());
      start(waiter, "UPDATE orders SET note = 'q' WHERE id = 4");
      await waitingFor(1);
      const { waiting, all } = data((await check("locks")).locks);
      expect(waiting[0]!.blocked_by).toEqual([0]);
      expect(all).toContainEqual({ pid: 0, user: null, table: "public.orders", mode: "RowExclusiveLock", tuple: false, granted: true });
    } finally {
      await run(at(), `ROLLBACK PREPARED '${name}'`);
    }
  });

  test("a table held by a migration: its figures stay estimates, everything else is read, in under 5 s", async () => {
    const migration = await session(at());
    await migration.query("BEGIN");
    await migration.query("LOCK TABLE orders IN ACCESS EXCLUSIVE MODE");
    const began = Date.now();
    const answer = await check();
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(Object.values(answer).filter((section) => section?.status === "unavailable")).toEqual([]);
    expect(tableOf(answer, "orders")).toMatchObject({ size_source: "estimate" });
    expect(tableOf(answer, "orders").table_bytes).toBeGreaterThan(10_000_000);
    expect(tableOf(answer, "customers").size_source).toBe("exact");
    expect(data(answer.indexes).items.find(({ name }) => name === "orders_note_idx")!.definition).toBeNull();
  });

  const counters = async () => data((await check()).server).counters;
  const countersSince = async () => Date.parse(data((await check()).server).counters.since!);

  test("the counters: the server's before any reset, then since the reset", async () => {
    const before = await countersSince();
    if (versionNum >= 150000) {
      const [row] = await run<{ own: string | null; server: Date }>(at(), "SELECT (SELECT stats_reset FROM pg_stat_database WHERE datname = current_database()) AS own, stats_reset AS server FROM pg_stat_bgwriter");
      expect([row!.own, before]).toEqual([null, row!.server.getTime()]);
      // The suite vacuumed and analyzed `orders`: the counters have run at least since then.
      const { source, seen } = await counters();
      expect(source).toBe("server");
      expect(Date.parse(seen!)).toBeGreaterThanOrEqual(began - 1_000);
      expect(Date.parse(seen!)).toBeLessThanOrEqual(Date.now() + 1_000);
    }
    await sleep(50);
    await run(at(), "SELECT pg_stat_reset()");
    // Before 15 the counters reach the readers through a file, a moment later.
    await until("the reset shows", async () => (await countersSince()) > before);
    expect(Date.now() - (await countersSince())).toBeLessThan(60_000);
    expect(await counters()).toMatchObject({ source: "database", seen: null });
  });

  test("a new database never takes the server's date as its own, nor says that it has counted for longer than it exists", async () => {
    const fresh = `fresh_${RUN}`;
    const [row] = await run<{ now: Date }>(admin!, "SELECT clock_timestamp() AS now");
    await run(admin!, `CREATE DATABASE ${fresh}`);
    try {
      const { counters } = data((await check("full", {}, {}, { ...app(), database: fresh })).server);
      const created = row!.now.getTime();
      if (counters.source === "database") expect(Date.parse(counters.since!)).toBeGreaterThanOrEqual(created - 1_000);
      else expect(counters.seen === null || Date.parse(counters.seen) >= created - 1_000).toBe(true);
      if (versionNum >= 150000) expect(counters).toMatchObject({ source: "server", since: expect.any(String) });
    } finally {
      await run(admin!, `DROP DATABASE IF EXISTS ${fresh} WITH (FORCE)`);
    }
  }, 20_000);

  test("rebuilding an index makes it the newest and leaves the set as it was; a new one changes it", async () => {
    await run(at(), "CREATE TABLE rebuilt (id int PRIMARY KEY, a int, b int)");
    try {
      const read = async () => tableOf(await check(), "rebuilt");
      expect(await read()).toMatchObject({ newest_index: { name: "rebuilt_pkey" }, index_set: null });
      await run(at(), "CREATE INDEX rebuilt_a_idx ON rebuilt (a)");
      const one = await read();
      expect(one).toMatchObject({ newest_index: { name: "rebuilt_a_idx" }, index_set: expect.any(String) });
      await run(at(), "REINDEX INDEX CONCURRENTLY rebuilt_pkey");
      expect(await read()).toMatchObject({ newest_index: { name: "rebuilt_pkey" }, index_set: one.index_set });
      await run(at(), "CREATE INDEX rebuilt_b_idx ON rebuilt (b)");
      expect((await read()).index_set).not.toBe(one.index_set);
    } finally {
      await run(at(), "DROP TABLE rebuilt");
    }
  }, 20_000);

  test("another index under the same name changes the set; a rebuild of any kind of index keeps it, also while the table is locked", async () => {
    await run(at(), "CREATE TABLE replaced (id int PRIMARY KEY, a text, b text)");
    try {
      const setOf = async (...statements: string[]) => {
        await run(at(), ...statements);
        return tableOf(await check(), "replaced").index_set;
      };
      const sets = [];
      for (const definition of ["(a)", "(b)", "(a, b)", "(a) INCLUDE (b)", "(a DESC)", "(a text_pattern_ops)", "USING hash (a)", "(lower(a))", "(upper(a))", "(a) WHERE id > 1", "(a) WHERE id > 2", "((a || 'x'), lower(b)) WHERE b IS NOT NULL AND id > 1"]) {
        const set = await setOf("DROP INDEX IF EXISTS replaced_idx", `CREATE INDEX replaced_idx ON replaced ${definition}`);
        expect(set).toEqual(expect.any(String));
        for (const rebuild of ["REINDEX INDEX CONCURRENTLY replaced_idx", "REINDEX TABLE CONCURRENTLY replaced", "REINDEX TABLE replaced", "VACUUM FULL replaced"]) expect([definition, rebuild, await setOf(rebuild)]).toEqual([definition, rebuild, set]);
        sets.push(set);
      }
      expect(new Set(sets).size).toBe(sets.length);
      const holder = await session(at());
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE replaced IN ACCESS EXCLUSIVE MODE");
      const locked = await setOf().finally(() => holder.query("ROLLBACK"));
      expect(locked).toBe(sets.at(-1)!);
    } finally {
      await run(at(), "DROP TABLE replaced");
    }
  }, 60_000);

  test("a role with no privilege on any table reads the same figures", async () => {
    const bare = `bare_${RUN}`;
    await run(at(), `CREATE USER "${bare}" WITH PASSWORD '${PASSWORD}'`);
    try {
      const answer = await check("full", {}, {}, at({ user: bare, password: PASSWORD }));
      expect(Object.values(answer).filter((section) => section?.status === "unavailable")).toEqual([]);
      expect(tableOf(answer, "orders")).toMatchObject({ size_source: "exact", can_change: false });
    } finally {
      await run(at(), `DROP ROLE "${bare}"`);
    }
  });

  test("a superuser role is refused", async () => {
    expect(await refused(check("full", {}, {}, at()))).toMatchObject({ code: "ROLE_NOT_SUPPORTED" });
  });

  test("the transaction refuses a write", async () => {
    // A function of the database's own, found by no query of the check: called through the same opening.
    const seen: string[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text;
      if (text?.includes("SAVEPOINT section") && !text.includes("ROLLBACK") && !seen.length) {
        seen.push("tried");
        return (original as (...a: unknown[]) => Promise<unknown>).call(this, "INSERT INTO public.mine VALUES (1)");
      }
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      expect(await refused(check("locks"))).toMatchObject({ code: "QUERY_FAILED", sqlstate: "25006" });
    } finally {
      pg.Client.prototype.query = original;
    }
    expect(await run(at(), "SELECT * FROM mine")).toEqual([]);
  });

  test("no connection left: TOO_MANY_CONNECTIONS", async () => {
    const taken: pg.Client[] = [];
    try {
      for (;;) {
        const client = new pg.Client(app());
        client.on("error", () => {});
        try {
          await client.connect();
        } catch {
          break;
        }
        taken.push(client);
      }
      expect(await refused(check())).toMatchObject({ code: "TOO_MANY_CONNECTIONS", sqlstate: "53300", message: "the database accepts no more connections" });
    } finally {
      await Promise.all(taken.map((client) => client.end()));
    }
  }, 20_000);

  test("one check at a time per database; the turn comes back, also after an error", async () => {
    const health = createHealthDatabase({ maxConcurrent: 1 });
    let release = () => {};
    const claimed = new Promise<void>((done) => (release = done));
    const first = health.check(app(), "locks", { onTurn: () => claimed });
    let turns = 0;
    expect(await refused(health.check(app(), "locks", { onTurn: async () => void turns++ }))).toMatchObject({ code: "WORKER_BUSY" });
    // Another database: the most at once.
    expect(await refused(health.check(at({ database: "postgres" }), "locks", { onTurn: async () => void turns++ }))).toMatchObject({ code: "WORKER_BUSY" });
    expect(turns).toBe(0);
    release();
    await first;
    expect(await refused(health.check(app(), "locks", { onTurn: () => Promise.reject(new Error("claim lost")) }))).toMatchObject({ message: "claim lost" });
    expect(await refused(health.check(app(), "locks", { onTurn: async () => {} }).then(() => health.check(at({ port: 1 }), "locks")))).toMatchObject({ code: "DATABASE_UNREACHABLE" });
    expect((await health.check(app(), "locks")).scope).toBe("locks");
  });

  test("past the day's checks nothing connects; the next UTC day starts again", async () => {
    let clock = Date.parse("2026-01-01T23:59:00Z");
    const health = createHealthDatabase({ dailyLimit: 2, now: () => clock });
    await health.check(app(), "locks");
    await health.check(app(), "locks");
    let connections = 0;
    const trap = net.createServer(() => void connections++);
    await new Promise<void>((done) => trap.listen(0, "127.0.0.1", done));
    let turns = 0;
    expect(await refused(health.check(app(), "locks", { onTurn: async () => void turns++ }))).toMatchObject({ code: "DAILY_LIMIT_REACHED" });
    expect([turns, connections]).toEqual([0, 0]);
    trap.close();
    clock += 120_000;
    expect((await health.check(app(), "locks")).scope).toBe("locks");
  });

  const active = async () => (await run<{ n: number }>(at(), "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'np-db-health'"))[0]!.n;
  /** Makes the check's first section run for as long as it is let: its query is followed by a sleep. */
  function slowly<T>(work: () => Promise<T>): Promise<T> {
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const config = args[0] as { text?: string };
      if (config?.text?.includes("WITH locks AS")) return (original as (...a: unknown[]) => Promise<unknown>).call(this, "/* np-db-health */ SELECT pg_sleep(60)");
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    return work().finally(() => (pg.Client.prototype.query = original));
  }

  test("a slow section times out alone, and the next ones are read", async () => {
    const answer = await slowly(() => check("full", { statementTimeoutMs: 200 }));
    expect(answer.locks).toEqual({ status: "unavailable", reason: "timed_out" });
    expect(answer.server!.status).toBe("ok");
  });

  test("past the budget no new section starts", async () => {
    const answer = await slowly(() => check("full", { statementTimeoutMs: 1_100, budgetMs: 1_000 }));
    expect(answer.locks).toEqual({ status: "unavailable", reason: "timed_out" });
    for (const section of [answer.server, answer.tables, answer.indexes, answer.database_size]) expect(section).toEqual({ status: "unavailable", reason: "skipped" });
  });

  test("the caller's time runs out, or it leaves: its statement is cancelled, and the database is free for another check", async () => {
    const controller = new AbortController();
    for (const request of [{ timeLeftMs: 500 }, { signal: controller.signal }] as HealthRequest[]) {
      const health = createHealthDatabase({ statementTimeoutMs: 5_000 });
      if (request.signal) setTimeout(() => controller.abort(), 500);
      const began = Date.now();
      await slowly(async () => expect(await refused(health.check(app(), "full", request))).toMatchObject({ code: "QUERY_TIMEOUT" }));
      expect(Date.now() - began).toBeLessThan(1_000);
      await until("the statement is gone from the server", async () => (await active()) === 0, 1_000);
      expect((await health.check(app(), "locks")).scope).toBe("locks");
    }
  });

  test("a worker that is killed: from 14, the server notices by itself", async () => {
    if (versionNum < 140000) return;
    const script = `
      const pg = require("pg");
      const original = pg.Client.prototype.query;
      pg.Client.prototype.query = function (...args) { return args[0]?.text?.includes("WITH locks AS") ? original.call(this, "SELECT pg_sleep(60)") : original.apply(this, args); };
      const { createHealthDatabase } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/healthDatabase.ts"))});
      await createHealthDatabase({ statementTimeoutMs: 5000 }).check(JSON.parse(process.env.CONNECTION), "locks");`;
    const worker = Bun.spawn([process.execPath, "-e", script], { cwd: resolve(import.meta.dir, ".."), env: { PATH: process.env.PATH ?? "", CONNECTION: JSON.stringify(app()) }, stdout: "ignore", stderr: "ignore" });
    await until("the statement runs", async () => (await active()) === 1);
    worker.kill("SIGKILL");
    await until("the server ended it", async () => (await active()) === 0, 2_500);
  }, 15_000);

  test("5,000 tables: the caps hold, and the answer says it is cut", async () => {
    await run(at(), "CREATE SCHEMA many", "DO $$ BEGIN FOR i IN 1..5000 LOOP EXECUTE format('CREATE TABLE many.t%s (id int, a int)', i); IF i <= 150 THEN EXECUTE format('CREATE INDEX ON many.t%s (a)', i); END IF; IF i % 500 = 0 THEN COMMIT; END IF; END LOOP; END $$");
    try {
      const answer = await check();
      expect(answer.tables).toMatchObject({ status: "ok", truncated: true });
      expect(data(answer.tables).items).toHaveLength(TABLES_MAX);
      expect(data(answer.tables).total).toBeGreaterThanOrEqual(5_000);
      expect(data(answer.tables).items.filter(({ size_source }) => size_source === "exact")).toHaveLength(EXACT_MAX);
      expect(answer.indexes).toMatchObject({ status: "ok", truncated: true });
      expect(data(answer.indexes).items).toHaveLength(INDEXES_MAX);
      expect(data(answer.indexes).items.filter(({ definition }) => definition !== null).length).toBeLessThanOrEqual(EXACT_MAX);
      expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(300_000);
    } finally {
      await run(at(), "DO $$ BEGIN FOR i IN 1..5000 LOOP EXECUTE format('DROP TABLE many.t%s', i); IF i % 500 = 0 THEN COMMIT; END IF; END LOOP; END $$", "DROP SCHEMA many");
    }
  }, 120_000);

  test("over the cap, an index that keeps a rule never takes the place of one that does not", async () => {
    await run(
      at(),
      "CREATE SCHEMA keys",
      `DO $$ BEGIN FOR i IN 1..${INDEXES_MAX + 10} LOOP EXECUTE format('CREATE TABLE keys.t%s AS SELECT 1 AS id', i); EXECUTE format('ALTER TABLE keys.t%s ADD PRIMARY KEY (id)', i); END LOOP; END $$`,
      "CREATE TABLE keys.plain (a int)",
      "CREATE INDEX plain_a_idx ON keys.plain (a)",
    );
    try {
      const { indexes } = await check();
      expect(indexes).toMatchObject({ status: "ok", truncated: true });
      const { items } = data(indexes);
      // The smallest of all, and before every key.
      expect(items.find(({ name }) => name === "plain_a_idx")).toMatchObject({ enforces: false });
      const [first, last] = [items.findIndex(({ enforces }) => enforces), items.findLastIndex(({ enforces, valid }) => valid && !enforces)];
      expect(first).toBeGreaterThan(last);
    } finally {
      await run(at(), "DROP SCHEMA keys CASCADE");
    }
  }, 30_000);

  test("foreign keys with no index that starts with their columns, in any order of them", async () => {
    await run(
      at(),
      "CREATE TABLE parents (a int, b int, UNIQUE (a, b))",
      "CREATE TABLE children (id serial, a int, b int, c int, CONSTRAINT pair FOREIGN KEY (a, b) REFERENCES parents (a, b))",
      "INSERT INTO children (c) SELECT 1 FROM generate_series(1, 100001)",
      "ANALYZE children",
    );
    try {
      const missing = [{ columns: ["a", "b"], references: "public.parents" }];
      const unindexed = async (...statements: string[]) => {
        await run(at(), ...statements);
        return tableOf(await check(), "children").unindexed_foreign_keys;
      };
      expect(await unindexed()).toEqual(missing);
      expect(await unindexed("CREATE INDEX one ON children (a)", "CREATE INDEX later ON children (c, a, b)", "CREATE INDEX part ON children (a, b) WHERE a > 1")).toEqual(missing);
      expect(await unindexed("CREATE INDEX swapped ON children (b, a, c)")).toEqual([]);
      const { items } = data((await check()).indexes);
      expect(items.find(({ name }) => name === "swapped")!.foreign_key_to).toBe("public.parents");
      expect(items.find(({ name }) => name === "one")!.foreign_key_to).toBeNull();
    } finally {
      await run(at(), "DROP TABLE children, parents");
    }
  }, 20_000);

  test("an index whose build failed is listed as invalid, with what builds it again", async () => {
    await run(at(), "CREATE TABLE repeated AS SELECT 1 AS n FROM generate_series(1, 2)");
    try {
      await expect(run(at(), "CREATE UNIQUE INDEX CONCURRENTLY repeated_n_key ON repeated (n)")).rejects.toThrow("could not create unique index");
      const found = data((await check()).indexes).items.find(({ name }) => name === "repeated_n_key");
      expect(found).toMatchObject({ valid: false, enforces: true, definition: "CREATE UNIQUE INDEX repeated_n_key ON public.repeated USING btree (n)" });
    } finally {
      await run(at(), "DROP TABLE repeated");
    }
  });

  test("a blocker's `state_since` finds that session only while it stays in that state", async () => {
    const holder = await session(app());
    await holder.query("BEGIN");
    await holder.query("UPDATE orders SET note = 's' WHERE id = 6");
    const waiter = await session(app());
    start(waiter, "UPDATE orders SET note = 't' WHERE id = 6");
    await waitingFor(1);
    const pid = await pidOf(holder);
    // Asking for its pid was a statement of its own: the state is read after it.
    const found = data((await check("locks")).locks).sessions.find((one) => one.pid === pid)!;
    const same = async () => (await run(at(), `SELECT 1 FROM pg_stat_activity WHERE pid = ${pid} AND state = 'idle in transaction' AND state_change = '${found.state_since}'`)).length;
    expect(await same()).toBe(1);
    await holder.query("SELECT 1");
    expect(await same()).toBe(0);
  });

  test("an index whose definition is too long to bring it back has none", async () => {
    await run(at(), `CREATE INDEX long_idx ON customers (id) WHERE name NOT IN (${Array.from({ length: 400 }, (_, i) => `'value-${i}-${"y".repeat(10)}'`).join(", ")})`);
    try {
      const found = data((await check()).indexes).items.find(({ name }) => name === "long_idx")!;
      expect(found).toMatchObject({ definition: null, enforces: false });
      expect(DEFINITION_MAX).toBeLessThan(400 * 20);
    } finally {
      await run(at(), "DROP INDEX long_idx");
    }
  });

  // Last, and only on a server made for this suite: every session on it ends.
  (HEALTH_URL ? test : test.skip)("a backend that dies takes the counters with it, and `since` says so", async () => {
    // As a server that was never reset: the version's own reset time, from here on, is not the database's.
    const before = await countersSince();
    const started = async () => (await run<{ at: Date }>(at(), "SELECT pg_postmaster_start_time() AS at"))[0]!.at.getTime();
    const start = await started();
    await sleep(1_100);
    // The shell's parent is the backend that runs the statement.
    await run(at(), "COPY (SELECT 1) TO PROGRAM 'kill -9 $PPID'").catch(() => {});
    await until("the server is back", async () => run(at(), "SELECT 1").then(() => true, () => false), 30_000);
    await until("the counters start again", async () => (await countersSince()) > before, 10_000);
    expect(await started()).toBe(start);
    expect(Date.now() - (await countersSince())).toBeLessThan(45_000);
  }, 60_000);
});

if (!HEALTH_URL && !admin) console.warn(`[integration] the health check's suite needs ${ADMIN_DATABASE_URL} or SQL_BROWSER_TEST_HEALTH_DATABASE_URL`);
