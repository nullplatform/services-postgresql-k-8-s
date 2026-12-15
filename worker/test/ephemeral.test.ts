import { describe, expect, test } from "bun:test";
import type { DatabaseConnection } from "../src/connection";
import { parametersDigest } from "../src/digest";
import { CLOCK_SKEW_MS, EXECUTE_ACTION, type EphemeralAnswer, WIRE_CODE, createEphemeralReadHandler, isEphemeralPayload } from "../src/ephemeral";
import { type Link, type LinkAction, type Platform, PlatformError, type Specification } from "../src/platform";
import { type Database, type DatabaseDescription, QueryError, type QueryResult, type TransactionMode } from "../src/postgres";
import { EPHEMERAL_TIMEOUT_MAX_MS } from "../src/protocol";
import { createReadActionHandler } from "../src/readAction";
import { type SealedPayload, createReplyKey, openSealed } from "../src/seal";
import { createStatementHandler } from "../src/statement";

// The reads as ephemeral link actions (ephemeral.ts): service-api moves the action to in_progress and
// delivers its identifiers synchronously; the worker reads the action back, verifies it, runs it and
// answers on stdout, sealed to the action's own reply key, without ever writing to the action.

const NRN = "organization=1:account=2:namespace=3:application=4";
const LINK: Link = { id: "lnk-1", status: "active", specification_id: "ls-1", entity_nrn: NRN };
const EPHEMERAL = { execution: "ephemeral", timeout_ms: 20000 };
const SPECS: Specification[] = [
  { id: "as-describe", slug: "describe-database", annotations: EPHEMERAL },
  { id: "as-query", slug: "run-query", annotations: EPHEMERAL },
  { id: "as-run", slug: "run-statement", annotations: {} },
];
// Distinctive values: none of them may appear in clear (the answer's code, the log).
const PASSWORD = "s3cret-Example-0001";
const SQL = "select marker_column from marker_table where marker = 'needle-0001'";
const ROW_VALUE = "row-value-0002";
const DB_WORDS = 'relation "marker_table" does not exist';
const CONNECTION: DatabaseConnection = { host: "db", port: 5432, database: "shop", user: "app", password: PASSWORD, ssl: false };
const ANSWER: QueryResult = { columns: [{ name: "marker_column", type: "text" }], rows: [[ROW_VALUE], ["second"]], row_count: 2, truncated: false, cut_cells: [], elapsed_ms: 4, command: "SELECT" };
const DESCRIPTION: DatabaseDescription = { engine: "postgresql", database: "shop", schemas: [{ name: "public", tables: [{ name: "marker_table", kind: "table", columns: [{ name: "marker_column", type: "text", nullable: true }] }] }], truncated: false };
/** The worker's clock in every test; the action moved to in_progress a second before. */
const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

type Slug = "run-query" | "describe-database" | "run-statement";

interface Options {
  link?: Link;
  /** Fields of the stored action that differ from an in_progress run-query of `user-7`, moved a second ago. */
  action?: Partial<LinkAction>;
  /** Fields of the delivery that differ from the identifiers service-api sends for that action. */
  notification?: Record<string, unknown>;
  specs?: Specification[];
  granted?: boolean;
  fail?: Error;
  /** A service-api read that fails: `action`, `link` or `specifications`. */
  failing?: string;
  sealMaxBytes?: number;
}

function setup(slug: Slug = "run-query", options: Options = {}) {
  const client = createReplyKey();
  const parameters: Record<string, unknown> =
    slug === "describe-database" ? { reply_key: client.replyKey } : slug === "run-query" ? { sql: SQL, limit: 50, reply_key: client.replyKey } : { sql: SQL, kind: "write" };
  const specificationId = SPECS.find((spec) => spec.slug === slug)!.id;
  const stored: LinkAction = { id: "act-1", link_id: "lnk-1", status: "in_progress", specification_id: specificationId, created_by: "user-7", parameters, results: {}, updated_at: ago(1000), ...options.action };
  const seen: string[] = [];
  const asked: Array<{ user: string; permission: string; nrn: string }> = [];
  const patches: unknown[] = [];
  const fail = (what: string) => {
    if (options.failing === what) throw new PlatformError(`${what} answered HTTP 503`);
  };
  const platform = {
    getLinkAction: async () => (seen.push("action"), fail("action"), structuredClone(stored)),
    getLink: async () => (seen.push("link"), fail("link"), options.link ?? LINK),
    listLinkActionSpecifications: async () => (seen.push("specifications"), fail("specifications"), options.specs ?? SPECS),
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
  const handler = createEphemeralReadHandler({ ...deps, now: () => NOW });
  const durable = createReadActionHandler(deps);
  const statement = createStatementHandler({ ...deps, claimSettleMs: 0, reportRetryMs: [0, 0, 0] });
  // What service-api sends: identifiers only, never the parameters.
  const payload: Record<string, unknown> = {
    action: EXECUTE_ACTION,
    id: "act-1",
    type: "custom",
    entity_nrn: NRN,
    created_by: "user-7",
    requested_by: "user-7",
    parameters_digest: parametersDigest(stored.parameters),
    specification: { id: specificationId, slug },
    link: { id: "lnk-1", entity_nrn: NRN, specification: { id: "ls-1", slug: "database-user" } },
    service: { id: "svc-1", specification: { id: "spec-pg", slug: "postgres-db" } },
    ...options.notification,
  };
  const open = (answer: EphemeralAnswer, privateKey = client.privateKey, actionId = "act-1"): SealedPayload => openSealed(answer.sealed!, privateKey, actionId);
  return { handler, durable, statement, payload, stored, seen, asked, patches, ran, logged, open, client };
}

/** One setup's own delivery, answered. */
async function answered(slug: Slug = "run-query", options: Options = {}): Promise<EphemeralAnswer> {
  const env = setup(slug, options);
  return env.handler(env.payload);
}

describe("an execution the worker answers", () => {
  test("run-query: the stored statement and limit, READ ONLY, sealed to the stored reply key; the action is never written", async () => {
    const env = setup();
    const answer = await env.handler(env.payload);
    expect(Object.keys(answer).sort()).toEqual(["ok", "sealed"]);
    expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
    expect(env.ran).toEqual([{ sql: SQL, limit: 50, mode: "read" }]);
    expect(env.asked).toEqual([{ user: "user-7", permission: "service:link:read", nrn: NRN }]);
    expect(env.patches).toEqual([]);
    expect(env.seen).toEqual(["action", "link", "specifications"]);
  });

  test("describe-database: the schemas, sealed", async () => {
    const env = setup("describe-database");
    const answer = await env.handler(env.payload);
    expect(env.open(answer)).toEqual({ ok: true, data: DESCRIPTION });
    expect(env.patches).toEqual([]);
  });

  test("parameters in the delivery are not read: the stored ones run", async () => {
    const env = setup();
    const answer = await env.handler({ ...env.payload, parameters: { sql: "select 'other'", limit: 1 } });
    expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
    expect(env.ran).toEqual([{ sql: SQL, limit: 50, mode: "read" }]);
  });

  test("a link that is updating is still answered", async () => {
    expect((await answered("run-query", { link: { ...LINK, status: "updating" } })).ok).toBe(true);
  });

  test("the same action delivered twice at once runs once", async () => {
    const env = setup();
    const [first, second] = await Promise.all([env.handler(env.payload), env.handler(env.payload)]);
    expect([first.ok, second.ok, second.code]).toEqual([true, false, "ALREADY_TAKEN"]);
    expect(env.ran).toHaveLength(1);
  });
});

describe("the answer is sealed to the action's own reply key", () => {
  test("a delivery that carries another key cannot choose where the answer is sealed", async () => {
    const env = setup();
    const other = createReplyKey();
    const answer = await env.handler({ ...env.payload, reply_key: other.replyKey, parameters: { ...env.stored.parameters, reply_key: other.replyKey }, execution: { reply_key: other.replyKey } });
    expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
    expect(() => env.open(answer, other.privateKey)).toThrow();
  });

  test("a failure's details are sealed to the stored key too", async () => {
    const env = setup("run-query", { granted: false });
    const other = createReplyKey();
    const answer = await env.handler({ ...env.payload, reply_key: other.replyKey });
    expect(env.open(answer)).toMatchObject({ ok: false, error: { code: "LINK_ACCESS_DENIED" } });
    expect(() => env.open(answer, other.privateKey)).toThrow();
  });

  test("a digest over parameters with another key does not match the stored action: refused before anything runs", async () => {
    const env = setup();
    const other = createReplyKey();
    const answer = await env.handler({ ...env.payload, parameters_digest: parametersDigest({ ...env.stored.parameters, reply_key: other.replyKey }) });
    expect(answer).toEqual({ ok: false, code: "PARAMETERS_MISMATCH" });
    expect(env.ran).toEqual([]);
  });

  test("the seal is bound to the action id", async () => {
    const env = setup();
    const answer = await env.handler(env.payload);
    expect(() => env.open(answer, env.client.privateKey, "act-2")).toThrow();
  });
});

describe("refusals while verifying: the code alone; nothing runs and nothing is written", () => {
  const refused = async (slug: Slug, options: Options) => {
    const env = setup(slug, options);
    const answer = await env.handler(env.payload);
    expect(answer.ok).toBe(false);
    expect(answer.sealed).toBeUndefined();
    expect(env.ran).toEqual([]);
    expect(env.patches).toEqual([]);
    expect(env.asked).toEqual([]);
    return { env, answer };
  };

  test("an action that is not in_progress", async () => {
    for (const status of ["pending", "pending_create", "success", "failed", "cancelled", undefined]) {
      const { env, answer } = await refused("run-query", { action: { status } });
      expect([status, answer.code]).toEqual([status, "ACTION_NOT_IN_PROGRESS"]);
      expect(env.seen).toEqual(["action"]);
    }
  });

  test("an action not created by the user who asked to execute it", async () => {
    for (const options of [{ notification: { requested_by: "user-8" } }, { action: { created_by: "user-8" } }, { action: { created_by: null } }, { action: { created_by: "" } }] as Options[]) {
      expect((await refused("run-query", options)).answer.code).toBe("NOT_ACTION_CREATOR");
    }
  });

  test("parameters other than the ones the execution was asked with", async () => {
    const parameters = (changes: Record<string, unknown>) => ({ sql: SQL, limit: 50, reply_key: createReplyKey().replyKey, ...changes });
    for (const [name, digest] of [
      ["another statement", parametersDigest(parameters({ sql: "select 2" }))],
      ["another limit", parametersDigest(parameters({ limit: 1000 }))],
      ["no parameters", parametersDigest({})],
    ] as Array<[string, string]>) {
      const { env, answer } = await refused("run-query", { notification: { parameters_digest: digest } });
      expect([name, answer.code]).toEqual([name, "PARAMETERS_MISMATCH"]);
      expect(env.seen).toEqual(["action"]);
    }
  });

  test("the action must be this link's, one of the link specification's reads, the one the delivery names, and ephemeral", async () => {
    const durableQuery = SPECS.map((spec) => (spec.slug === "run-query" ? { ...spec, annotations: {} } : spec));
    const cases: Array<[string, Slug, Options]> = [
      ["NOT_A_READ_ACTION", "run-query", { action: { link_id: "lnk-2" } }],
      ["NOT_A_READ_ACTION", "run-query", { action: { link_id: undefined } }],
      ["NOT_A_READ_ACTION", "run-query", { action: { specification_id: "as-elsewhere" } }],
      ["NOT_A_READ_ACTION", "describe-database", { notification: { specification: { id: "as-query", slug: "run-query" } } }],
      ["NOT_A_READ_ACTION", "run-statement", {}],
      ["ACTION_NOT_EPHEMERAL", "run-query", { specs: durableQuery }],
      ["ACTION_NOT_EPHEMERAL", "run-query", { specs: SPECS.map((spec) => ({ ...spec, annotations: null })) }],
    ];
    for (const [code, slug, options] of cases) expect([code, slug, (await refused(slug, options)).answer.code]).toEqual([code, slug, code]);
  });

  test("an action that moved to in_progress longer ago than the specification's timeout, plus the skew margin, is never answered", async () => {
    const limit = EPHEMERAL.timeout_ms + CLOCK_SKEW_MS;
    expect((await answered("run-query", { action: { updated_at: ago(limit) } })).ok).toBe(true);
    expect((await answered("run-query", { action: { updated_at: ago(-CLOCK_SKEW_MS) } })).ok).toBe(true);
    for (const updated_at of [ago(limit + 1), ago(-CLOCK_SKEW_MS - 1), ago(3_600_000), undefined, "yesterday"]) {
      expect([updated_at, (await refused("run-query", { action: { updated_at } })).answer.code]).toEqual([updated_at, "EXECUTION_EXPIRED"]);
    }
    // A shorter timeout on the specification is a shorter window; none named is the most service-api accepts.
    const withTimeout = (timeout_ms?: number) => SPECS.map((spec) => ({ ...spec, annotations: { execution: "ephemeral", ...(timeout_ms === undefined ? {} : { timeout_ms }) } }));
    expect((await refused("run-query", { specs: withTimeout(5000), action: { updated_at: ago(5000 + CLOCK_SKEW_MS + 1) } })).answer.code).toBe("EXECUTION_EXPIRED");
    expect((await answered("run-query", { specs: withTimeout(), action: { updated_at: ago(EPHEMERAL_TIMEOUT_MAX_MS + CLOCK_SKEW_MS) } })).ok).toBe(true);
    expect((await refused("run-query", { specs: withTimeout(), action: { updated_at: ago(EPHEMERAL_TIMEOUT_MAX_MS + CLOCK_SKEW_MS + 1) } })).answer.code).toBe("EXECUTION_EXPIRED");
  });

  test("a link that is not open, or names no specification", async () => {
    for (const link of [{ ...LINK, status: "deleting" }, { ...LINK, status: undefined }, { ...LINK, specification_id: undefined }]) {
      expect((await refused("run-query", { link })).answer.code).toBe("LINK_NOT_READY");
    }
  });

  test("stored parameters the read does not accept, or a reply key no answer can be sealed to", async () => {
    for (const parameters of [{ sql: SQL, limit: 50 }, { sql: SQL, limit: 50, reply_key: "short" }, { sql: SQL, limit: 50, reply_key: "A".repeat(43) }, { sql: "", limit: 50, reply_key: createReplyKey().replyKey }]) {
      const { answer } = await refused("run-query", { action: { parameters } });
      expect(answer).toEqual({ ok: false, code: "BAD_REQUEST" });
    }
  });

  test("a delivery with a malformed id, link, slug, requester or digest is refused without a call", async () => {
    for (const broken of [
      { id: "../x" },
      { id: 7 },
      { link: { id: 7 } },
      { link: undefined },
      { specification: undefined },
      { requested_by: undefined },
      { requested_by: "" },
      { requested_by: 7 },
      { parameters_digest: undefined },
      { parameters_digest: "ABC" },
      { parameters_digest: "F".repeat(64) },
    ]) {
      const env = setup();
      expect(await env.handler({ ...env.payload, ...broken })).toEqual({ ok: false, code: "BAD_REQUEST" });
      expect(env.seen).toEqual([]);
    }
  });

  test("a service-api read that fails answers PLATFORM", async () => {
    for (const failing of ["action", "link", "specifications"]) expect([failing, (await refused("run-query", { failing })).answer.code]).toEqual([failing, "PLATFORM"]);
  });
});

describe("after verifying: the code in clear, the details sealed", () => {
  test("the creator must hold service:link:read on the link", async () => {
    const env = setup("run-query", { granted: false });
    const answer = await env.handler(env.payload);
    expect(answer.code).toBe("LINK_ACCESS_DENIED");
    expect(env.open(answer)).toMatchObject({ ok: false, error: { code: "LINK_ACCESS_DENIED", message: expect.stringContaining("service:link:read") } });
    expect(env.ran).toEqual([]);
  });

  test("a write is refused with the code the plugin offers run-statement for", async () => {
    const env = setup("run-query", { action: { parameters: { sql: "insert into customers (id) values (1)", limit: 50, reply_key: createReplyKey().replyKey } } });
    const answer = await env.handler(env.payload);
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
    expect(env.patches).toEqual([]);
  });

  test("an answer too large even for its columns: RESULT_TOO_LARGE; one too large in rows is cut", async () => {
    expect((await answered("run-query", { sealMaxBytes: 32 })).code).toBe("RESULT_TOO_LARGE");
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
  test("the log and the clear code never hold the statement, the rows, the database's words, the reply key, the digest or the password", async () => {
    const clear: string[] = [];
    for (const options of [{}, { fail: new QueryError(`${DB_WORDS} ${PASSWORD}`, 400, "QUERY_FAILED") }, { granted: false }, { notification: { parameters_digest: parametersDigest({ sql: "select 2" }) } }] as Options[]) {
      const env = setup("run-query", options);
      const answer = await env.handler(env.payload);
      clear.push(JSON.stringify({ ok: answer.ok, code: answer.code }), ...env.logged);
      expect(JSON.stringify(answer)).not.toContain(PASSWORD);
      expect(env.logged.join("\n")).toContain("[sql-browser]");
      for (const word of [env.client.replyKey, String(env.payload.parameters_digest)]) expect(env.logged.join("\n")).not.toContain(word);
    }
    for (const word of ["needle-0001", "marker_table", ROW_VALUE, PASSWORD]) expect(clear.join("\n")).not.toContain(word);
  });

  test("the durable read route leaves an ephemeral action alone: it runs only through its execute call", async () => {
    const env = setup("run-query", { action: { status: "pending" } });
    const outcome = await env.durable({ ...env.payload, action: "service:action:create" });
    expect(outcome).toMatchObject({ status: "ignored", code: "ACTION_IS_EPHEMERAL" });
    expect(env.patches).toEqual([]);
    expect(env.ran).toEqual([]);
  });

  test("so does run-statement, for a specification declared ephemeral", async () => {
    const specs = SPECS.map((spec) => (spec.slug === "run-statement" ? { ...spec, annotations: EPHEMERAL } : spec));
    const env = setup("run-statement", { action: { status: "pending" }, specs });
    const outcome = await env.statement({ ...env.payload, action: "service:action:create" });
    expect(outcome).toMatchObject({ status: "ignored", message: expect.stringContaining("ACTION_IS_EPHEMERAL") });
    expect(env.patches).toEqual([]);
    expect(env.ran).toEqual([]);
  });
});

describe("the pieces", () => {
  test("the digest is service-api's, byte for byte (the same library, the same vectors)", () => {
    expect(parametersDigest({ z: { b: 1, a: [2, { d: 1, c: " " }] }, a: "x" })).toBe("8a0ea6255ba1491d5b232110dd739b5764a684d9348e779c613868b9e36d670a");
    expect(parametersDigest({ sql: "select 1", limit: 50, reply_key: "e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM" })).toBe("e36514e72766edf6e3e100aec752b03dcc761eb0ecd401f6b29d5b0fa13151bc");
    expect(parametersDigest(undefined)).toBe("44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
    expect(parametersDigest({ limit: 200, sql: "select 1" })).toBe(parametersDigest({ sql: "select 1", limit: 200 }));
  });

  test("which payloads are executions; every code this worker answers is one service-api accepts", () => {
    expect(isEphemeralPayload({ action: EXECUTE_ACTION })).toBe(true);
    for (const action of ["service:action:create", "service:action:update", undefined]) expect(isEphemeralPayload({ action, specification: { slug: "run-query" } })).toBe(false);
    for (const code of ["ACTION_NOT_IN_PROGRESS", "NOT_ACTION_CREATOR", "PARAMETERS_MISMATCH", "NOT_A_READ_ACTION", "ACTION_NOT_EPHEMERAL", "EXECUTION_EXPIRED", "LINK_NOT_READY", "ALREADY_TAKEN", "QUERY_FAILED", "WRITE_STATEMENT", "DESTRUCTIVE_STATEMENT", "RESULT_TOO_LARGE", "WORKER"]) expect(WIRE_CODE.test(code)).toBe(true);
  });
});
