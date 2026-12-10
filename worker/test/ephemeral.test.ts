import { describe, expect, test } from "bun:test";
import type { DatabaseConnection } from "../src/connection";
import { parametersDigest } from "../src/digest";
import { EXECUTE_ACTION, type EphemeralAnswer, WIRE_CODE, createEphemeralReadHandler, isEphemeralPayload } from "../src/ephemeral";
import { type Link, type LinkAction, type LinkActionExecution, type Platform, PlatformError } from "../src/platform";
import { type Database, type DatabaseDescription, QueryError, type QueryResult, type TransactionMode } from "../src/postgres";
import { createReadActionHandler } from "../src/readAction";
import { type SealedPayload, createReplyKey, openSealed } from "../src/seal";

// The reads as ephemeral link actions (ephemeral.ts): service-api records a running execution and
// delivers it synchronously; the worker verifies it against service-api, runs it and answers on
// stdout, sealed, without ever writing to the action.

const NRN = "organization=1:account=2:namespace=3:application=4";
const LINK: Link = { id: "lnk-1", status: "active", specification_id: "ls-1", entity_nrn: NRN };
const SPECS = [
  { id: "as-describe", slug: "describe-database" },
  { id: "as-query", slug: "run-query" },
  { id: "as-run", slug: "run-statement" },
];
// Distinctive values: any appearance of one in clear (the answer's code, the log) is a leak.
const PASSWORD = "s3cret-Example-0001";
const SQL = "select secret_column from leaky_table where marker = 'needle-0001'";
const ROW_VALUE = "row-value-0002";
const DB_WORDS = 'relation "leaky_table" does not exist';
const CONNECTION: DatabaseConnection = { host: "db", port: 5432, database: "shop", user: "app", password: PASSWORD, ssl: false };
const ANSWER: QueryResult = { columns: [{ name: "secret_column", type: "text" }], rows: [[ROW_VALUE], ["second"]], row_count: 2, truncated: false, cut_cells: [], elapsed_ms: 4, command: "SELECT" };
const DESCRIPTION: DatabaseDescription = { engine: "postgresql", database: "shop", schemas: [{ name: "public", tables: [{ name: "leaky_table", kind: "table", columns: [{ name: "secret_column", type: "text", nullable: true }] }] }], truncated: false };

interface Options {
  link?: Link;
  /** Fields of the stored action that differ from a granted ephemeral run-query by `user-7`. */
  action?: Partial<LinkAction>;
  /** Fields of the recorded execution that differ from a `running` one by `user-7` over the parameters. */
  execution?: Partial<LinkActionExecution>;
  /** Fields of the delivery's `execution`. */
  delivered?: Record<string, unknown>;
  /** Fields of the delivery (`parameters` replaces the recorded ones). */
  notification?: Record<string, unknown>;
  granted?: boolean;
  fail?: Error;
  /** A service-api read that fails: `execution`, `action`, `link` or `specifications`. */
  failing?: string;
  sealMaxBytes?: number;
}

function setup(slug: "run-query" | "describe-database" | "run-statement" = "run-query", options: Options = {}) {
  const client = createReplyKey();
  const parameters: Record<string, unknown> = slug === "describe-database" ? {} : { sql: SQL, limit: 50 };
  const specificationId = SPECS.find((spec) => spec.slug === slug)!.id;
  const stored: LinkAction = { id: "act-1", link_id: "lnk-1", status: "pending", specification_id: specificationId, created_by: "user-7", parameters, results: {}, execution_mode: "ephemeral", ...options.action };
  const recorded: LinkActionExecution = { id: "exe-1", action_id: "act-1", executed_by: "user-7", status: "running", parameters_digest: parametersDigest(parameters), ...options.execution };
  const seen: string[] = [];
  const asked: Array<{ user: string; permission: string; nrn: string }> = [];
  const patches: unknown[] = [];
  const fail = (what: string) => {
    if (options.failing === what) throw new PlatformError(`${what} answered HTTP 503`);
  };
  const platform = {
    getLinkActionExecution: async (_link: string, actionId: string, executionId: string) => {
      seen.push(`execution ${executionId}`);
      fail("execution");
      if (executionId !== recorded.id || actionId !== recorded.action_id) throw new PlatformError("not found", 404, "NOT_FOUND");
      return structuredClone(recorded);
    },
    getLinkAction: async () => (seen.push("action"), fail("action"), structuredClone(stored)),
    getLink: async () => (seen.push("link"), fail("link"), options.link ?? LINK),
    listLinkActionSpecifications: async () => (seen.push("specifications"), fail("specifications"), SPECS),
    isActionGranted: async (user: string, permission: string, nrn: string) => {
      asked.push({ user, permission, nrn });
      return options.granted ?? true;
    },
    updateLinkAction: async (...args: unknown[]) => void patches.push(args),
  } as unknown as Platform;
  const ran: Array<{ sql?: string; limit?: number; mode?: TransactionMode }> = [];
  const database: Database = {
    async describe() {
      ran.push({});
      if (options.fail) throw options.fail;
      return DESCRIPTION;
    },
    async query(_connection, sql, limit, mode) {
      ran.push({ sql, limit, mode });
      if (options.fail) throw options.fail;
      return ANSWER;
    },
  };
  const logged: string[] = [];
  const deps = { platform, database, resolveConnection: async () => CONNECTION, log: (text: string) => void logged.push(text), ...(options.sealMaxBytes ? { sealMaxBytes: options.sealMaxBytes } : {}) };
  const handler = createEphemeralReadHandler(deps);
  const durable = createReadActionHandler(deps);
  const payload: Record<string, unknown> = {
    id: "act-1",
    action: EXECUTE_ACTION,
    type: "custom",
    specification: { id: specificationId, slug },
    link: { id: "lnk-1", entity_nrn: NRN, specification: { id: "ls-1", slug: "database-user" }, dimensions: {} },
    service: { id: "svc-1", specification: { id: "spec-pg", slug: "postgres-db" }, dimensions: {} },
    parameters,
    created_by: "user-7",
    entity_nrn: NRN,
    execution: { id: "exe-1", executed_by: "user-7", reply_key: client.replyKey, timeout_ms: 20000, ...options.delivered },
    ...options.notification,
  };
  const open = (answer: EphemeralAnswer): SealedPayload => openSealed(answer.sealed!, client.privateKey, "act-1");
  return { handler, durable, payload, stored, recorded, seen, asked, patches, ran, logged, open, client };
}

describe("an execution the worker runs", () => {
  test("run-query: the recorded statement and limit, READ ONLY, its answer sealed to the execution's reply key; the action is never written", async () => {
    const env = setup();
    const answer = await env.handler(env.payload);
    expect(Object.keys(answer).sort()).toEqual(["ok", "sealed"]);
    expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
    expect(env.ran).toEqual([{ sql: SQL, limit: 50, mode: "read" }]);
    expect(env.asked).toEqual([{ user: "user-7", permission: "service:link:read", nrn: NRN }]);
    expect(env.patches).toEqual([]);
    // The execution is read first: the proof the delivery is genuine.
    expect(env.seen).toEqual(["execution exe-1", "action", "link", "specifications"]);
  });

  test("describe-database: the schemas, sealed", async () => {
    const env = setup("describe-database");
    const answer = await env.handler(env.payload);
    expect(env.open(answer)).toEqual({ ok: true, data: DESCRIPTION });
    expect(env.patches).toEqual([]);
  });

  test("an approved permission (pending_create) runs: service-api already decided it holds", async () => {
    const env = setup("run-query", { action: { status: "pending_create" } });
    expect((await env.handler(env.payload)).ok).toBe(true);
  });

  test("the same execution delivered twice at once runs once", async () => {
    const env = setup();
    const [first, second] = await Promise.all([env.handler(env.payload), env.handler(env.payload)]);
    expect([first.ok, second.ok, second.code]).toEqual([true, false, "ALREADY_TAKEN"]);
    expect(env.ran).toHaveLength(1);
  });

  test("the stored specification decides which read runs, never the delivery's slug", async () => {
    const env = setup("describe-database");
    const answer = await env.handler({ ...env.payload, specification: { id: "as-query", slug: "run-query" } });
    expect(env.open(answer)).toEqual({ ok: true, data: DESCRIPTION });
  });
});

describe("refusals: the answer says why; the database is never opened", () => {
  const refused = async (slug: Parameters<typeof setup>[0], options: Options) => {
    const env = setup(slug, options);
    const answer = await env.handler(env.payload);
    expect(answer.ok).toBe(false);
    expect(env.ran).toEqual([]);
    expect(env.patches).toEqual([]);
    return { env, answer };
  };

  test("an execution that is not running, of another action, or unknown", async () => {
    for (const status of ["success", "failed", undefined]) {
      const { env, answer } = await refused("run-query", { execution: { status } });
      expect(answer.code).toBe("EXECUTION_NOT_RUNNING");
      expect(env.open(answer)).toMatchObject({ ok: false, error: { status: 409, code: "EXECUTION_NOT_RUNNING" } });
      expect(env.seen).toEqual(["execution exe-1"]);
    }
    expect((await refused("run-query", { delivered: { id: "exe-forged" } })).answer.code).toBe("NOT_FOUND");
    expect((await refused("run-query", { execution: { action_id: "act-other" } })).answer.code).toBe("NOT_FOUND");
  });

  test("an execution by another user than the one who created the action", async () => {
    const cases: Array<[string, Options]> = [
      ["EXECUTION_MISMATCH", { delivered: { executed_by: "user-8" } }],
      ["LINK_ACCESS_DENIED", { execution: { executed_by: null } }],
      ["NOT_ACTION_CREATOR", { execution: { executed_by: "user-8" }, delivered: { executed_by: "user-8" } }],
      ["NOT_ACTION_CREATOR", { action: { created_by: null } }],
    ];
    for (const [code, options] of cases) expect([code, (await refused("run-query", options)).answer.code]).toEqual([code, code]);
  });

  test("a statement other than the one service-api recorded never runs", async () => {
    for (const [name, options] of [
      ["another statement", { notification: { parameters: { sql: "drop table customers", limit: 50 } } }],
      ["another limit", { notification: { parameters: { sql: SQL, limit: 1000 } } }],
      ["a reply key among the parameters", { notification: { parameters: { sql: SQL, limit: 50, reply_key: "k" } } }],
      ["no parameters", { notification: { parameters: undefined } }],
      ["no digest recorded", { execution: { parameters_digest: null } }],
    ] as Array<[string, Options]>) {
      const { env, answer } = await refused("run-query", options);
      expect([name, answer.code]).toEqual([name, "PARAMETERS_MISMATCH"]);
      expect(env.seen).toEqual(["execution exe-1"]);
    }
  });

  test("the action must be this link's, ephemeral, and one of the link specification's reads", async () => {
    const cases: Array<[string, Parameters<typeof setup>[0], Options]> = [
      ["NOT_A_READ_ACTION", "run-query", { action: { link_id: "lnk-2" } }],
      ["NOT_A_READ_ACTION", "run-query", { action: { link_id: undefined } }],
      ["ACTION_NOT_EPHEMERAL", "run-query", { action: { execution_mode: "durable" } }],
      ["ACTION_NOT_EPHEMERAL", "run-query", { action: { execution_mode: undefined } }],
      ["NOT_A_READ_ACTION", "run-statement", {}],
      ["NOT_A_READ_ACTION", "run-query", { action: { specification_id: "as-elsewhere" } }],
    ];
    for (const [code, slug, options] of cases) expect([code, slug, (await refused(slug, options)).answer.code]).toEqual([code, slug, code]);
  });

  test("a link that is not open, or names no specification", async () => {
    for (const link of [{ ...LINK, status: "deleting" }, { ...LINK, specification_id: undefined }]) {
      expect((await refused("run-query", { link })).answer.code).toBe("LINK_NOT_READY");
    }
  });

  test("the reply key comes with the execution and must be usable: without one, the code alone", async () => {
    for (const reply_key of [undefined, "short", "A".repeat(43)]) {
      const { answer } = await refused("run-query", { delivered: { reply_key } });
      expect(answer).toEqual({ ok: false, code: "BAD_REQUEST" });
    }
  });

  test("the user who created the action must hold service:link:read on the link", async () => {
    const { env, answer } = await refused("run-query", { granted: false });
    expect(answer.code).toBe("LINK_ACCESS_DENIED");
    expect(env.open(answer)).toMatchObject({ ok: false, error: { code: "LINK_ACCESS_DENIED", message: expect.stringContaining("service:link:read") } });
  });

  test("a delivery with no valid action, link or execution id is refused without a call", async () => {
    for (const broken of [{ id: "../x" }, { link: { id: 7 } }, { link: undefined }, { execution: { reply_key: "k" } }, { execution: "exe-1" }]) {
      const env = setup();
      expect((await env.handler({ ...env.payload, ...broken })).code).toBe("BAD_REQUEST");
      expect(env.seen).toEqual([]);
    }
  });

  test("a service-api read that fails answers PLATFORM", async () => {
    for (const failing of ["execution", "action", "link", "specifications"]) expect([failing, (await refused("run-query", { failing })).answer.code]).toEqual([failing, "PLATFORM"]);
  });
});

describe("failures from the database", () => {
  test("a write is refused with the code the plugin offers run-statement for", async () => {
    const env = setup("run-query", { notification: {} });
    env.recorded.parameters_digest = parametersDigest({ sql: "insert into customers (id) values (1)", limit: 50 });
    const answer = await env.handler({ ...env.payload, parameters: { sql: "insert into customers (id) values (1)", limit: 50 } });
    expect(answer.code).toBe("WRITE_STATEMENT");
    expect(env.ran).toEqual([]);
  });

  test("the database's words and SQLSTATE only sealed; the code in clear", async () => {
    const env = setup("run-query", { fail: new QueryError(`${DB_WORDS} (password ${PASSWORD})`, 400, "QUERY_FAILED", 27, "42P01") });
    const answer = await env.handler(env.payload);
    expect(answer.code).toBe("QUERY_FAILED");
    const opened = env.open(answer);
    expect(opened).toMatchObject({ ok: false, error: { code: "QUERY_FAILED", position: 27, sqlstate: "42P01", message: expect.stringContaining(DB_WORDS) } });
    expect(JSON.stringify(opened)).not.toContain(PASSWORD);
  });

  test("an answer too large even for its columns: RESULT_TOO_LARGE; one too large in rows is cut", async () => {
    expect((await setup("run-query", { sealMaxBytes: 32 }).handler(setup().payload)).code).toBe("RESULT_TOO_LARGE");
    const env = setup("run-query", { sealMaxBytes: Buffer.byteLength(JSON.stringify({ ok: true, data: ANSWER })) - 1 });
    const opened = env.open(await env.handler(env.payload)) as { ok: true; data: QueryResult };
    expect(opened.data).toMatchObject({ truncated: true });
    expect(opened.data.rows.length).toBeLessThan(2);
  });

  test("an unexpected error is WORKER", async () => {
    const env = setup("run-query", { fail: new Error("boom") });
    expect((await env.handler(env.payload)).code).toBe("WORKER");
  });
});

describe("what leaves the worker", () => {
  test("the log and the clear code never hold the statement, the rows, the database's words, the reply key or the password", async () => {
    const outputs: string[] = [];
    const logs: string[] = [];
    for (const options of [{}, { fail: new QueryError(`${DB_WORDS} ${PASSWORD}`, 400, "QUERY_FAILED") }, { granted: false }, { notification: { parameters: { sql: `${SQL} -- forged`, limit: 50 } } }] as Options[]) {
      const env = setup("run-query", options);
      const answer = await env.handler(env.payload);
      outputs.push(JSON.stringify({ ok: answer.ok, code: answer.code }));
      logs.push(...env.logged);
      expect(JSON.stringify(answer)).not.toContain(PASSWORD);
      for (const word of [env.client.replyKey]) expect(env.logged.join("\n")).not.toContain(word);
    }
    const clear = [...outputs, ...logs].join("\n");
    expect(logs.join("\n")).toContain("[sql-browser]");
    for (const word of ["needle-0001", "leaky_table", ROW_VALUE, PASSWORD, "forged"]) expect(clear).not.toContain(word);
  });

  test("a durable delivery of an ephemeral action is left alone: it runs only through an execution", async () => {
    const env = setup();
    const outcome = await env.durable({ ...env.payload, action: "service:action:create" });
    expect(outcome).toMatchObject({ status: "ignored", code: "ACTION_IS_EPHEMERAL" });
    expect(env.patches).toEqual([]);
    expect(env.ran).toEqual([]);
  });
});

describe("the pieces", () => {
  test("the digest is service-api's, byte for byte (vectors from main-service-api src/lib/parametersDigest.js)", () => {
    expect(parametersDigest({ sql: "select 1 -- ñ", limit: 200, nested: { b: 1, a: [2, { d: 1, c: " " }] } })).toBe("bfc6b87eb1112fbf78549d2b0dc5cb018be589e7af6a7a90d3b2b17f97af8b32");
    expect(parametersDigest(undefined)).toBe("44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
    expect(parametersDigest({ limit: 200, sql: "select 1 -- ñ" })).toBe(parametersDigest({ sql: "select 1 -- ñ", limit: 200 }));
  });

  test("which payloads are executions; every code this worker raises is one service-api records", () => {
    expect(isEphemeralPayload({ action: EXECUTE_ACTION })).toBe(true);
    for (const action of ["service:action:create", "service:action:update", undefined]) expect(isEphemeralPayload({ action, specification: { slug: "run-query" } })).toBe(false);
    for (const code of ["EXECUTION_NOT_RUNNING", "PARAMETERS_MISMATCH", "QUERY_FAILED", "WRITE_STATEMENT", "DESTRUCTIVE_STATEMENT", "RESULT_TOO_LARGE", "WORKER"]) expect(WIRE_CODE.test(code)).toBe(true);
  });
});
