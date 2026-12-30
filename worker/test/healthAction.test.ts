import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type Logger, handle, noopTracing, recordingPlatform } from "@nullplatform/plugin";
import Ajv from "ajv";
import type { DatabaseConnection } from "../src/connection";
import type { HealthAnswer, HealthScope } from "../src/health";
import { type HealthDatabase, type HealthRequest, createHealthDatabase } from "../src/healthDatabase";
import { type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError, type Specification } from "../src/platform";
import { createWorker, leaveSyncAlone } from "../src/plugin";
import { type Database, QueryError } from "../src/postgres";
import { SYNC_READ_ACTIONS, isSyncReadSpecification } from "../src/protocol";
import { createReplyKey, openSealed, seal } from "../src/seal";
import { EXECUTE_ACTION, type SyncAnswer, createSyncActionHandler } from "../src/syncAction";
import { db, integration } from "./database";

// `describe-health` as a synchronous link action: the same verification, claim and close as the reads
// (syncAction.test.ts), with its own permission, scope and database step (healthDatabase.ts).

const NRN = "organization=1:account=2:namespace=3:application=4";
const LINK: Link = { id: "lnk-1", status: "active", specification_id: "ls-1", entity_nrn: NRN };
const SPEC: Specification = { id: "as-health", slug: "describe-health", annotations: { execution: "sync", persist_result: false, timeout_ms: 20000 } };
const PASSWORD = "s3cret-Example-0001";
const CONNECTION: DatabaseConnection = { host: "db", port: 5432, database: "shop", user: "app", password: PASSWORD, ssl: false };
const ANSWER: HealthAnswer = { engine: "postgresql", scope: "full", read_at: "2026-01-01T00:00:00.000Z", database: "shop", user: "app", own_sessions: "link", locks: { status: "ok", data: { waiting: [], sessions: [], all: [] } } };
const PERMISSION = "service:example:health";

interface Options {
  parameters?: unknown;
  /** What the claim returns as the action's parameters, when they changed since they were read. */
  claimed?: unknown;
  granted?: boolean;
  off?: boolean;
  /** Raised in place of a turn, before the claim; or once it ran, after it. */
  noTurn?: Error;
  fail?: Error;
  database?: HealthDatabase;
  connection?: DatabaseConnection;
  specs?: Specification[];
}

function setup(options: Options = {}) {
  const client = createReplyKey();
  const expires = new Date(Date.now() + 19_000).toISOString();
  const stored: LinkAction = { id: "act-1", link_id: "lnk-1", status: "pending", specification_id: SPEC.id, created_by: "user-7", parameters: (options.parameters ?? { scope: "full" }) as Record<string, unknown>, results: { execution_input: { reply_key: client.replyKey }, execution_expires_at: expires } };
  const moves: LinkActionReport[] = [];
  const asked: string[] = [];
  const platform = {
    getLinkAction: async () => structuredClone(stored),
    getLink: async () => LINK,
    listLinkActionSpecifications: async () => options.specs ?? [SPEC],
    isActionGranted: async (_user: string, permission: string) => (asked.push(permission), options.granted ?? true),
    moveLinkAction: async (_link: string, _action: string, report: LinkActionReport) => {
      moves.push(report);
      if (stored.status !== (report.status === "in_progress" ? "pending" : "in_progress")) throw new PlatformError("PATCH answered HTTP 409", 409);
      stored.status = report.status;
      const answer = structuredClone(stored);
      return report.status === "in_progress" && options.claimed ? { ...answer, parameters: options.claimed } : answer;
    },
  } as unknown as Platform;
  const ran: HealthScope[] = [];
  const requests: HealthRequest[] = [];
  const database: HealthDatabase = options.database ?? {
    async check(_connection, scope, request = {}) {
      requests.push(request);
      if (options.noTurn) throw options.noTurn;
      await request.onTurn?.(1_000);
      ran.push(scope);
      if (options.fail) throw options.fail;
      return { ...ANSWER, scope };
    },
  };
  const explorer = new Proxy({}, { get: () => () => Promise.reject(new Error("the query explorer's database was asked")) }) as Database;
  const logged: string[] = [];
  const handler = createSyncActionHandler({ platform, database: explorer, resolveConnection: async () => options.connection ?? CONNECTION, health: options.off ? undefined : { database, permission: PERMISSION }, log: (text) => void logged.push(text) });
  const payload = { action: EXECUTE_ACTION, id: "act-1", requested_by: "user-7", execution_expires_at: expires, specification: { id: SPEC.id, slug: "describe-health" }, link: { id: "lnk-1" } };
  const open = (answer: SyncAnswer) => openSealed(answer.sealed!, client.privateKey, "act-1");
  return { handler, payload, stored, moves, asked, ran, requests, logged, open };
}

describe("describe-health, executed", () => {
  test("each scope: its own permission, the claim, the check, the answer sealed; nothing of it on the action", async () => {
    for (const scope of ["full", "locks"] as const) {
      const env = setup({ parameters: { scope } });
      const answer = await env.handler(env.payload);
      expect(env.open(answer)).toEqual({ ok: true, data: { ...ANSWER, scope } });
      expect([env.asked, env.ran, env.moves]).toEqual([[PERMISSION], [scope], [{ status: "in_progress" }, { status: "success" }]]);
    }
  });

  test("the agent's cancellation reaches the check", async () => {
    const env = setup();
    const { signal } = new AbortController();
    await env.handler(env.payload, { signal });
    expect(env.requests[0]!.signal).toBe(signal);
  });

  test("without the permission, or with a scope that is not one of the two, nothing runs and the action ends failed", async () => {
    for (const [options, code] of [[{ granted: false }, "LINK_ACCESS_DENIED"], [{ parameters: { scope: "all" } }, "BAD_REQUEST"], [{ parameters: {} }, "BAD_REQUEST"], [{ parameters: { scope: "full", sql: "select 1" } }, "BAD_REQUEST"]] as Array<[Options, string]>) {
      const env = setup(options);
      expect((await env.handler(env.payload)).error).toEqual({ code });
      expect([env.ran, env.stored.status, env.moves.at(-1)]).toEqual([[], "failed", { status: "failed", results: { error: { code } } }]);
    }
  });

  test("a scope that changed between the check of the permission and the claim runs nothing", async () => {
    const env = setup({ parameters: { scope: "locks" }, claimed: { scope: "full" } });
    expect((await env.handler(env.payload)).error).toEqual({ code: "BAD_REQUEST" });
    expect([env.ran, env.stored.status]).toEqual([[], "failed"]);
  });

  test("turned off, busy or past the day's limit: nothing is claimed, the action can be executed again", async () => {
    for (const [options, code] of [[{ off: true }, "HEALTH_DISABLED"], [{ noTurn: new QueryError("busy", 429, "WORKER_BUSY") }, "WORKER_BUSY"], [{ noTurn: new QueryError("limit", 429, "DAILY_LIMIT_REACHED") }, "DAILY_LIMIT_REACHED"]] as Array<[Options, string]>) {
      const env = setup(options);
      expect((await env.handler(env.payload)).error).toEqual({ code });
      expect([env.moves, env.stored.status]).toEqual([[], "pending"]);
    }
  });

  test("a database that accepts no more connections: its code in clear, its words sealed", async () => {
    const env = setup({ fail: new QueryError("the database accepts no more connections", 424, "TOO_MANY_CONNECTIONS", undefined, "53300") });
    const answer = await env.handler(env.payload);
    expect(answer.error).toEqual({ code: "TOO_MANY_CONNECTIONS" });
    expect(env.open(answer)).toEqual({ ok: false, error: { status: 424, code: "TOO_MANY_CONNECTIONS", message: "the database accepts no more connections", sqlstate: "53300" } });
    expect(env.moves.at(-1)).toEqual({ status: "failed", results: { error: { code: "TOO_MANY_CONNECTIONS" } } });
  });

  test("a specification that would store the result is refused", async () => {
    const env = setup({ specs: [{ ...SPEC, annotations: { execution: "sync" } }] });
    expect(await env.handler(env.payload)).toEqual({ error: { code: "ACTION_NOT_SYNC" } });
    expect(env.moves).toEqual([]);
  });
});

describe("its specification", () => {
  const spec = JSON.parse(readFileSync(join(import.meta.dir, "../../postgres-db/specs/links/database-user/actions/describe-health.json.tpl"), "utf8"));

  test("a sync custom action whose result is not persisted, with the worker's parameters", () => {
    expect(spec).toMatchObject({ slug: "describe-health", type: "custom", retryable: false, parallelize: true, annotations: { execution: "sync", persist_result: false, timeout_ms: 20000 } });
    expect(isSyncReadSpecification(spec)).toBe(true);
    const valid = new Ajv({ strict: false }).compile(spec.parameters.schema);
    for (const [parameters, accepted] of [[{ scope: "full" }, true], [{ scope: "locks" }, true], [{}, false], [{ scope: "all" }, false], [{ scope: "full", reply_key: "k" }, false]] as const) expect([parameters, valid(parameters)]).toEqual([parameters, accepted]);
  });

  test("its result is a sealed answer and nothing else", () => {
    const valid = new Ajv().compile(spec.results.schema);
    const sealed = seal(createReplyKey().replyKey, "act-1", { ok: true, data: ANSWER });
    expect([valid({ sealed }), valid({}), valid({ sealed, tables: [] }), valid(ANSWER)]).toEqual([true, false, false, false]);
  });
});

describe("routing", () => {
  function worker(queryExplorer: boolean) {
    const spawned: string[][] = [];
    const executed: unknown[] = [];
    const other = async () => Promise.reject(new Error("another route ran"));
    const plugin = createWorker({
      package: { name: "postgres-db", version: "1.2.3" }, sources: ["service"], commandTypes: ["action"], read: other, statement: other, queryExplorer,
      sync: queryExplorer ? async (payload) => (executed.push(payload), { error: { code: "STUB" } }) : leaveSyncAlone,
      bridge: { entrypoint: "/entrypoint", servicePath: "/service", overridesPaths: [], env: {}, spawn: async (argv: string[]) => (spawned.push(argv), { exitCode: 0, stdout: "", stderr: "" }), mirror: { stdout: () => {}, stderr: () => {} } } as unknown as Parameters<typeof createWorker>[0]["bridge"],
    });
    const log: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
    const answer = async (notification: Record<string, unknown>) => JSON.parse(JSON.parse((await handle(plugin, JSON.stringify({ notification }), { log, fetch: recordingPlatform().fetch, tracing: noopTracing })).output).data.stdout);
    return { answer, spawned, executed };
  }
  const notification = (action: string) => ({ id: "act-1", action, specification: { id: "as-health", slug: "describe-health" }, link: { id: "lnk-1" } });

  test("a durable notification of it is ignored on both pins: no request and no bash", async () => {
    for (const queryExplorer of [true, false]) {
      const env = worker(queryExplorer);
      for (const action of ["service:action:create", "service:action:update"]) expect(await env.answer(notification(action))).toEqual({ action_id: "act-1", status: "ignored", code: "ACTION_IS_SYNC", message: expect.any(String) });
      expect(await env.answer({ specification: { slug: "describe-health" } })).toMatchObject({ action_id: "", status: "ignored" });
      expect([env.spawned, env.executed]).toEqual([[], []]);
    }
  });

  test("its execution goes to the sync route; the service's pin refuses it", async () => {
    const env = worker(true);
    expect(await env.answer(notification(EXECUTE_ACTION))).toEqual({ error: { code: "STUB" } });
    expect(env.executed).toHaveLength(1);
    const service = worker(false);
    expect(await service.answer(notification(EXECUTE_ACTION))).toEqual({ error: { code: "SQL_BROWSER_NOT_CONFIGURED" } });
    expect(service.spawned).toEqual([]);
  });

  test("the slugs the execute route answers", () => expect(SYNC_READ_ACTIONS).toEqual(["describe-database", "run-query", "describe-health"]));
});

describe("a setting the worker cannot use", () => {
  const start = async (env: Record<string, string>) => {
    const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "../src/index.ts"), "--describe"], { env: { PATH: process.env.PATH ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
    const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    return { stderr, exitCode };
  };
  const NOWHERE = { SQL_BROWSER_DEV_DATABASE_URL: "postgresql://nobody:x@127.0.0.1:1/nowhere" };

  test("stops it at startup, and says which one; the service's pin does not read them", async () => {
    const over = await start({ ...NOWHERE, SQL_BROWSER_HEALTH_BUDGET_MS: "60000" });
    expect([over.exitCode, over.stderr]).toEqual([1, expect.stringContaining("refusing to start: SQL_BROWSER_HEALTH_BUDGET_MS must be an integer between 1000 and 12000")]);
    expect((await start({ ...NOWHERE, SQL_BROWSER_PERMISSION_HEALTH: "" })).exitCode).toBe(1);
    expect((await start({ ...NOWHERE, SQL_BROWSER_HEALTH_BUDGET_MS: "12000" })).exitCode).toBe(0);
    expect((await start({ SQL_BROWSER_HEALTH_BUDGET_MS: "60000" })).exitCode).toBe(0);
  });
});

integration("describe-health, on the local database", () => {
  test("the log holds ids, sections, codes and times: no table, role, database, host or password", async () => {
    const seen: string[] = [];
    const original = { error: console.error, log: console.log, warn: console.warn };
    for (const name of ["error", "log", "warn"] as const) console[name] = (...args: unknown[]) => void seen.push(args.join(" "));
    try {
      const good = setup({ database: createHealthDatabase(), connection: db.readOnly });
      const answer = good.open(await good.handler(good.payload));
      expect(JSON.stringify(answer)).toContain('"customers"');
      const superuser = setup({ database: createHealthDatabase(), connection: db.admin });
      expect((await superuser.handler(superuser.payload)).error).toEqual({ code: "ROLE_NOT_SUPPORTED" });
      const wrongPassword = setup({ database: createHealthDatabase(), connection: { ...db.readOnly, password: PASSWORD } });
      expect((await wrongPassword.handler(wrongPassword.payload)).error).toEqual({ code: "DATABASE_UNREACHABLE" });
      const nowhere = setup({ database: createHealthDatabase(), connection: { ...db.readOnly, port: 1 } });
      expect((await nowhere.handler(nowhere.payload)).error).toEqual({ code: "DATABASE_UNREACHABLE" });
      seen.push(...good.logged, ...superuser.logged, ...wrongPassword.logged, ...nowhere.logged);
    } finally {
      Object.assign(console, original);
    }
    expect(seen.length).toBeGreaterThanOrEqual(5);
    const text = seen.join("\n");
    for (const word of ["customers", "orders", "public", "browser_ro", "shop", "127.0.0.1", db.readOnly.password, db.admin.password, PASSWORD]) expect([word, text.includes(word)]).toEqual([word, false]);
  });

  test("as started (dev/run.ts): the answer, sealed by the worker and opened here", async () => {
    const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "../dev/run.ts"), "describe-health", "full"], { env: { PATH: process.env.PATH ?? "", SQL_BROWSER_DEV_DATABASE_URL: db.url }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const { ok, data } = JSON.parse(stdout) as { ok: boolean; data: HealthAnswer };
    expect(ok).toBe(true);
    if (data.tables?.status !== "ok") throw new Error("the tables were not read");
    expect(data.tables.data.items.map(({ name }) => name)).toContain("customers");
    expect(stderr).toMatch(/describe-health [0-9a-f-]+: locks ok \d+ ms/);
    expect(stdout + stderr).not.toContain(db.readOnly.password);
  });
});
