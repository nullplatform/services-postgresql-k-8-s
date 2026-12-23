import { describe, expect, test } from "bun:test";
import type { DatabaseConnection } from "../src/connection";
import { type Link, type LinkAction, type Platform, PlatformError, type Specification } from "../src/platform";
import { type Database, type DatabaseDescription, QueryError, type QueryResult, type TransactionMode, createPostgres } from "../src/postgres";
import { SYNC_TIMEOUT_DEFAULT_MS } from "../src/protocol";
import { createReadActionHandler } from "../src/readAction";
import { type SealedPayload, createReplyKey, openSealed } from "../src/seal";
import { createStatementHandler } from "../src/statement";
import { ANSWER_MARGIN_MS, CLOCK_SKEW_MS, EXECUTE_ACTION, type SyncAnswer, WIRE_CODE, createSyncActionHandler, isSyncPayload } from "../src/syncAction";
import { standIn } from "./standIn";

// The reads as synchronous link actions (syncAction.ts): service-api moves the action to in_progress,
// stores the execute call's input on it (results.execution_input), and delivers its identifiers
// synchronously; the worker reads the action back, verifies it, runs it and answers on stdout, sealed
// to the action's reply key, without ever writing to the action.

const NRN = "organization=1:account=2:namespace=3:application=4";
const LINK: Link = { id: "lnk-1", status: "active", specification_id: "ls-1", entity_nrn: NRN };
const SYNC = { execution: "sync", persist_result: false, timeout_ms: 20000 };
const SPECS: Specification[] = [
  { id: "as-describe", slug: "describe-database", annotations: SYNC },
  { id: "as-query", slug: "run-query", annotations: SYNC },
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
  /** Fields of the stored action that differ from an in_progress run-query of `user-7`, moved a second ago, holding the execute call's reply key. */
  action?: Partial<LinkAction>;
  /** Fields of the delivery that differ from the identifiers service-api sends for that action. */
  notification?: Record<string, unknown>;
  specs?: Specification[];
  /** What service-api answers when the list is read again, past the cache; `specs` when not set. */
  freshSpecs?: Specification[];
  granted?: boolean;
  fail?: Error;
  /** A service-api read that fails: `action`, `link` or `specifications`. */
  failing?: string;
  sealMaxBytes?: number;
  /** A database in place of the fake one (which answers at once). */
  database?: Database;
  /** The link's connection, as resolved. */
  connection?: DatabaseConnection;
  /** Runs while the connection is resolved, before the database step. */
  resolving?: () => void;
  /** The worker's clock, NOW when not set. */
  now?: () => number;
}

function setup(slug: Slug = "run-query", options: Options = {}) {
  const client = createReplyKey();
  // A sync read's parameters hold no reply key: it comes with the execute call.
  const parameters: Record<string, unknown> = slug === "describe-database" ? {} : slug === "run-query" ? { sql: SQL, limit: 50 } : { sql: SQL, kind: "write" };
  const specificationId = SPECS.find((spec) => spec.slug === slug)!.id;
  // What the execute call stored when it moved the action to in_progress: its input, as received.
  const results = { execution_input: { reply_key: client.replyKey } };
  const stored: LinkAction = { id: "act-1", link_id: "lnk-1", status: "in_progress", specification_id: specificationId, created_by: "user-7", parameters, results, updated_at: ago(1000), ...options.action };
  const seen: string[] = [];
  const asked: Array<{ user: string; permission: string; nrn: string }> = [];
  const patches: unknown[] = [];
  const fail = (what: string) => {
    if (options.failing === what) throw new PlatformError(`${what} answered HTTP 503`);
  };
  const platform = {
    getLinkAction: async () => (seen.push("action"), fail("action"), structuredClone(stored)),
    getLink: async () => (seen.push("link"), fail("link"), options.link ?? LINK),
    listLinkActionSpecifications: async (_id: string, list?: { fresh?: boolean }) => {
      seen.push(list?.fresh ? "specifications (fresh)" : "specifications");
      fail("specifications");
      return (list?.fresh ? options.freshSpecs : undefined) ?? options.specs ?? SPECS;
    },
    isActionGranted: async (user: string, permission: string, nrn: string) => {
      asked.push({ user, permission, nrn });
      return options.granted ?? true;
    },
    updateLinkAction: async (...args: unknown[]) => void patches.push(args),
  } as unknown as Platform;
  const ran: Array<{ sql?: string; limit?: number; mode?: TransactionMode }> = [];
  /** The time left each request was given (RequestOptions.timeLeftMs). */
  const timeLeft: Array<number | undefined> = [];
  const fake: Database = {
    async describe(_connection, requestOptions) {
      ran.push({});
      timeLeft.push(requestOptions?.timeLeftMs);
      if (options.fail) throw options.fail;
      return DESCRIPTION;
    },
    async query(_connection, sql, limit, mode, requestOptions) {
      ran.push({ sql, limit, mode });
      timeLeft.push(requestOptions?.timeLeftMs);
      if (options.fail) throw options.fail;
      return ANSWER;
    },
  };
  const database = options.database ?? fake;
  const resolveConnection = async () => {
    options.resolving?.();
    return options.connection ?? CONNECTION;
  };
  const logged: string[] = [];
  const deps = { platform, database, resolveConnection, log: (text: string) => void logged.push(text), ...(options.sealMaxBytes ? { sealMaxBytes: options.sealMaxBytes } : {}) };
  const handler = createSyncActionHandler({ ...deps, now: options.now ?? (() => NOW) });
  const durable = createReadActionHandler(deps);
  const statement = createStatementHandler({ ...deps, claimSettleMs: 0, reportRetryMs: [0, 0, 0] });
  // What service-api sends: identifiers, never the parameters nor the execution input.
  const payload: Record<string, unknown> = {
    action: EXECUTE_ACTION,
    id: "act-1",
    type: "custom",
    entity_nrn: NRN,
    created_by: "user-7",
    requested_by: "user-7",
    specification: { id: specificationId, slug },
    link: { id: "lnk-1", entity_nrn: NRN, specification: { id: "ls-1", slug: "database-user" } },
    service: { id: "svc-1", specification: { id: "spec-pg", slug: "postgres-db" } },
    ...options.notification,
  };
  const open = (answer: SyncAnswer, privateKey = client.privateKey, actionId = "act-1"): SealedPayload => openSealed(answer.sealed!, privateKey, actionId);
  return { handler, durable, statement, payload, stored, seen, asked, patches, ran, timeLeft, logged, open, client };
}

/** One setup's own delivery, answered. */
async function answered(slug: Slug = "run-query", options: Options = {}): Promise<SyncAnswer> {
  const env = setup(slug, options);
  return env.handler(env.payload);
}

describe("an execution the worker answers", () => {
  test("run-query: the stored statement and limit, READ ONLY, sealed to the action's reply key; the action is never written", async () => {
    const env = setup();
    const answer = await env.handler(env.payload);
    expect(Object.keys(answer)).toEqual(["sealed"]);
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
    expect((await answered("run-query", { link: { ...LINK, status: "updating" } })).error).toBeUndefined();
  });
});

describe("an action is executed again only when nothing of it ran", () => {
  test("the same delivery twice at once in this process: the second is ALREADY_TAKEN, the code alone", async () => {
    const env = setup();
    const [first, second] = await Promise.all([env.handler(env.payload), env.handler(env.payload)]);
    expect([first.error, second]).toEqual([undefined, { error: { code: "ALREADY_TAKEN" } }]);
    expect(env.ran).toHaveLength(1);
    expect(env.seen).toEqual(["action", "link", "specifications"]);
  });

  test("a delivery repeated after the first ended: the action is no longer in_progress", async () => {
    for (const [status, results] of [["success", {}], ["failed", { error: { code: "timeout" } }], ["pending", {}]] as Array<[string, LinkAction["results"]]>) {
      const env = setup("run-query", { action: { status, results } });
      expect(await env.handler(env.payload)).toEqual({ error: { code: "ACTION_NOT_IN_PROGRESS" } });
      expect(env.ran).toEqual([]);
      expect(env.asked).toEqual([]);
    }
  });

  test("an execution that got no turn on the database says not_run; the same action, executed again with a new reply key, runs and succeeds", async () => {
    for (const [slug, data] of [["run-query", ANSWER], ["describe-database", DESCRIPTION]] as Array<[Slug, unknown]>) {
      let clock = NOW;
      const options: Options = { fail: new QueryError("nothing ran, try again", 429, "WORKER_BUSY"), now: () => clock };
      const env = setup(slug, options);
      const busy = await env.handler(env.payload);
      expect(busy.error).toEqual({ code: "WORKER_BUSY", not_run: true });
      expect(env.open(busy)).toEqual({ ok: false, error: { status: 429, code: "WORKER_BUSY", message: "nothing ran, try again" } });

      // An hour later, long past the first execution's time: service-api moved the action again, with the new call's input.
      clock += 3_600_000;
      const next = createReplyKey();
      Object.assign(env.stored, { results: { execution_input: { reply_key: next.replyKey } }, updated_at: new Date(clock - 1000).toISOString() });
      options.fail = undefined;
      const answer = await env.handler(env.payload);
      expect(answer.error).toBeUndefined();
      expect(env.open(answer, next.privateKey)).toEqual({ ok: true, data });
      expect(() => env.open(answer)).toThrow();
      expect(env.patches).toEqual([]);
    }
  });

  test("no other failure says not_run, whatever code or words an error brings", async () => {
    const failures: Array<[string, Options]> = [
      ...["QUERY_TIMEOUT", "QUERY_CANCELED", "QUERY_FAILED", "DATABASE_UNREACHABLE", "ROLE_CHECK_FAILED", "RESULT_TOO_LARGE"].map((code): [string, Options] => [code, { fail: new QueryError("WORKER_BUSY: nothing ran, try again", 429, code) }]),
      // An error as the driver raises it: its own code never reaches the answer.
      ["WORKER", { fail: Object.assign(new Error("nothing ran, try again"), { code: "WORKER_BUSY", not_run: true }) }],
      ["EXECUTION_EXPIRED", { action: { updated_at: ago(SYNC.timeout_ms) } }],
      ["EXECUTION_EXPIRED", { action: { updated_at: ago(3_600_000) } }],
      ["LINK_ACCESS_DENIED", { granted: false }],
      ["LINK_NOT_READY", { link: { ...LINK, status: "deleting" } }],
    ];
    for (const [code, options] of failures) expect((await answered("run-query", options)).error).toEqual({ code });
  });
});

describe("the answer is sealed to the reply key of the action's execution_input", () => {
  test("it opens with the private half of that key, and with no other", async () => {
    const env = setup();
    const answer = await env.handler(env.payload);
    expect(env.open(answer, env.client.privateKey)).toEqual({ ok: true, data: ANSWER });
    expect(() => env.open(answer, createReplyKey().privateKey)).toThrow();
  });

  test("an action that holds no usable key is BAD_REQUEST, the code alone, before /authz or the database", async () => {
    const { replyKey } = createReplyKey();
    const variants: Array<LinkAction["results"]> = [
      {},
      null,
      undefined,
      { reply_key: replyKey },
      { execution_input: null },
      { execution_input: replyKey },
      { execution_input: [replyKey] },
      { execution_input: {} },
      ...[null, 7, "", "short", [replyKey], `${"A".repeat(43)}=`, `${"A".repeat(42)}+`, replyKey.slice(1)].map((reply_key) => ({ execution_input: { reply_key } })),
      // A low-order point: well formed, but nothing can be sealed to it.
      { execution_input: { reply_key: "A".repeat(43) } },
    ];
    for (const results of variants) {
      const env = setup("run-query", { action: { results } });
      expect([JSON.stringify(results), await env.handler(env.payload)]).toEqual([JSON.stringify(results), { error: { code: "BAD_REQUEST" } }]);
      expect(env.asked).toEqual([]);
      expect(env.ran).toEqual([]);
      expect(env.patches).toEqual([]);
    }
  });

  test("keys in the delivery are not read", async () => {
    const env = setup();
    const other = createReplyKey();
    const input = { reply_key: other.replyKey };
    const answer = await env.handler({ ...env.payload, ...input, parameters: { ...env.stored.parameters, ...input }, execution_input: input, results: { execution_input: input } });
    expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
    expect(() => env.open(answer, other.privateKey)).toThrow();
  });

  test("a failure's details are sealed to it too", async () => {
    const env = setup("run-query", { granted: false });
    const answer = await env.handler(env.payload);
    expect(env.open(answer)).toMatchObject({ ok: false, error: { code: "LINK_ACCESS_DENIED" } });
    expect(() => env.open(answer, createReplyKey().privateKey)).toThrow();
  });

  test("the seal is bound to the action id", async () => {
    const env = setup();
    const answer = await env.handler(env.payload);
    expect(() => env.open(answer, env.client.privateKey, "act-2")).toThrow();
  });
});

describe("a specification that changed after its list was cached", () => {
  const durableQuery = SPECS.map((spec) => (spec.slug === "run-query" ? { ...spec, annotations: {} } : spec));

  test("made sync since: the list is read again and the read is answered", async () => {
    const env = setup("run-query", { specs: durableQuery, freshSpecs: SPECS });
    const answer = await env.handler(env.payload);
    expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
    expect(env.seen).toEqual(["action", "link", "specifications", "specifications (fresh)"]);
  });

  test("created since: the list is read again and the read is answered", async () => {
    const env = setup("run-query", { specs: SPECS.filter((spec) => spec.slug !== "run-query"), freshSpecs: SPECS });
    const answer = await env.handler(env.payload);
    expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
    expect(env.seen).toEqual(["action", "link", "specifications", "specifications (fresh)"]);
  });

  test("what the list answers when read again is what counts: a specification not sync there is refused", async () => {
    const env = setup("run-query", { specs: durableQuery, freshSpecs: durableQuery });
    const answer = await env.handler(env.payload);
    expect([answer, env.ran]).toEqual([{ error: { code: "ACTION_NOT_SYNC" } }, []]);
  });
});

describe("refusals while verifying: the code alone; nothing runs and nothing is written", () => {
  const refused = async (slug: Slug, options: Options) => {
    const env = setup(slug, options);
    const answer = await env.handler(env.payload);
    // The code alone: nothing sealed, and no message beside it.
    expect(answer).toEqual({ error: { code: expect.stringMatching(WIRE_CODE) } });
    expect(env.ran).toEqual([]);
    expect(env.patches).toEqual([]);
    expect(env.asked).toEqual([]);
    return { env, answer };
  };

  test("an action that is not in_progress", async () => {
    for (const status of ["pending", "pending_create", "success", "failed", "cancelled", undefined]) {
      const { env, answer } = await refused("run-query", { action: { status } });
      expect([status, answer.error?.code]).toEqual([status, "ACTION_NOT_IN_PROGRESS"]);
      expect(env.seen).toEqual(["action"]);
    }
  });

  test("an action not created by the user who asked to execute it", async () => {
    for (const options of [{ notification: { requested_by: "user-8" } }, { action: { created_by: "user-8" } }, { action: { created_by: null } }, { action: { created_by: "" } }] as Options[]) {
      expect((await refused("run-query", options)).answer.error?.code).toBe("NOT_ACTION_CREATOR");
    }
  });

  test("the action must be this link's, one of the link specification's reads, the one the delivery names, and sync with its result not persisted", async () => {
    const durableQuery = SPECS.map((spec) => (spec.slug === "run-query" ? { ...spec, annotations: {} } : spec));
    const cases: Array<[string, Slug, Options]> = [
      ["NOT_A_READ_ACTION", "run-query", { action: { link_id: "lnk-2" } }],
      ["NOT_A_READ_ACTION", "run-query", { action: { link_id: undefined } }],
      ["NOT_A_READ_ACTION", "run-query", { action: { specification_id: "as-elsewhere" } }],
      ["NOT_A_READ_ACTION", "describe-database", { notification: { specification: { id: "as-query", slug: "run-query" } } }],
      ["NOT_A_READ_ACTION", "run-statement", {}],
      ["ACTION_NOT_SYNC", "run-query", { specs: durableQuery }],
      ["ACTION_NOT_SYNC", "run-query", { specs: SPECS.map((spec) => ({ ...spec, annotations: null })) }],
      // Its result would be stored: not one of these reads.
      ...[{ execution: "sync" }, { ...SYNC, persist_result: true }, { ...SYNC, execution: "async" }].map((annotations): [string, Slug, Options] => ["ACTION_NOT_SYNC", "run-query", { specs: SPECS.map((spec) => ({ ...spec, annotations })) }]),
    ];
    for (const [code, slug, options] of cases) expect([code, slug, (await refused(slug, options)).answer.error?.code]).toEqual([code, slug, code]);
  });

  test("a specification the cached list does not hold as a sync read is read again, once, before it is refused", async () => {
    const durableQuery = SPECS.map((spec) => (spec.slug === "run-query" ? { ...spec, annotations: {} } : spec));
    const withoutQuery = SPECS.filter((spec) => spec.slug !== "run-query");
    // Still not sync, or still not there, when read again: refused as before, after one more read.
    for (const [code, specs] of [["ACTION_NOT_SYNC", durableQuery], ["NOT_A_READ_ACTION", withoutQuery]] as Array<[string, Specification[]]>) {
      const { env, answer } = await refused("run-query", { specs });
      expect([code, answer.error?.code]).toEqual([code, code]);
      expect(env.seen).toEqual(["action", "link", "specifications", "specifications (fresh)"]);
    }
  });

  test("an action that moved to in_progress longer ago than the specification's timeout, plus the skew margin, is never answered", async () => {
    const limit = SYNC.timeout_ms + CLOCK_SKEW_MS;
    // Up to the limit the action is verified; whether its read still runs is the time left for it (below).
    const atLimit = setup("run-query", { action: { updated_at: ago(limit) } });
    const lastVerified = await atLimit.handler(atLimit.payload);
    expect([lastVerified.error?.code, atLimit.asked.length, atLimit.ran]).toEqual(["EXECUTION_EXPIRED", 1, []]);
    expect((await answered("run-query", { action: { updated_at: ago(-CLOCK_SKEW_MS) } })).error).toBeUndefined();
    for (const updated_at of [ago(limit + 1), ago(-CLOCK_SKEW_MS - 1), ago(3_600_000), undefined, "yesterday"]) {
      expect([updated_at, (await refused("run-query", { action: { updated_at } })).answer.error?.code]).toEqual([updated_at, "EXECUTION_EXPIRED"]);
    }
    // A shorter timeout on the specification is a shorter window; none named is service-api's default.
    const withTimeout = (timeout_ms?: number) => SPECS.map((spec) => ({ ...spec, annotations: { execution: "sync", persist_result: false, ...(timeout_ms === undefined ? {} : { timeout_ms }) } }));
    expect((await refused("run-query", { specs: withTimeout(5000), action: { updated_at: ago(5000 + CLOCK_SKEW_MS + 1) } })).answer.error?.code).toBe("EXECUTION_EXPIRED");
    expect((await answered("run-query", { specs: withTimeout(), action: { updated_at: ago(SYNC_TIMEOUT_DEFAULT_MS - ANSWER_MARGIN_MS - 1) } })).error).toBeUndefined();
    expect((await refused("run-query", { specs: withTimeout(), action: { updated_at: ago(SYNC_TIMEOUT_DEFAULT_MS + CLOCK_SKEW_MS + 1) } })).answer.error?.code).toBe("EXECUTION_EXPIRED");
  });

  test("a link that is not open, or names no specification", async () => {
    for (const link of [{ ...LINK, status: "deleting" }, { ...LINK, status: undefined }, { ...LINK, specification_id: undefined }]) {
      expect((await refused("run-query", { link })).answer.error?.code).toBe("LINK_NOT_READY");
    }
  });

  test("stored parameters the read does not accept, a reply key among them included", async () => {
    for (const [slug, parameters] of [
      ["run-query", { sql: SQL, limit: 50, reply_key: createReplyKey().replyKey }],
      ["run-query", { sql: "", limit: 50 }],
      ["run-query", { sql: SQL, limit: 0 }],
      ["run-query", { limit: 50 }],
      ["describe-database", { reply_key: createReplyKey().replyKey }],
    ] as Array<[Slug, Record<string, unknown>]>) {
      const { answer } = await refused(slug, { action: { parameters } });
      expect([slug, JSON.stringify(parameters).slice(0, 40), answer]).toEqual([slug, JSON.stringify(parameters).slice(0, 40), { error: { code: "BAD_REQUEST" } }]);
    }
  });

  test("a delivery with a malformed id, link, slug or requester is refused without a call", async () => {
    for (const broken of [
      { id: "../x" },
      { id: 7 },
      { link: { id: 7 } },
      { link: undefined },
      { specification: undefined },
      { requested_by: undefined },
      { requested_by: "" },
      { requested_by: 7 },
    ]) {
      const env = setup();
      expect(await env.handler({ ...env.payload, ...broken })).toEqual({ error: { code: "BAD_REQUEST" } });
      expect(env.seen).toEqual([]);
    }
  });

  test("a service-api read that fails answers PLATFORM", async () => {
    for (const failing of ["action", "link", "specifications"]) expect([failing, (await refused("run-query", { failing })).answer.error?.code]).toEqual([failing, "PLATFORM"]);
  });
});

describe("after verifying: the code in clear, the details sealed", () => {
  test("the creator must hold service:link:read on the link", async () => {
    const env = setup("run-query", { granted: false });
    const answer = await env.handler(env.payload);
    expect(answer.error?.code).toBe("LINK_ACCESS_DENIED");
    expect(env.open(answer)).toMatchObject({ ok: false, error: { code: "LINK_ACCESS_DENIED", message: expect.stringContaining("service:link:read") } });
    expect(env.ran).toEqual([]);
  });

  test("a write is refused with the code the plugin offers run-statement for", async () => {
    const env = setup("run-query", { action: { parameters: { sql: "insert into customers (id) values (1)", limit: 50 } } });
    const answer = await env.handler(env.payload);
    expect(answer.error?.code).toBe("WRITE_STATEMENT");
    expect(env.ran).toEqual([]);
  });

  test("the database's words and SQLSTATE only sealed; the code in clear", async () => {
    const env = setup("run-query", { fail: new QueryError(`${DB_WORDS} (password ${PASSWORD})`, 400, "QUERY_FAILED", 27, "42P01") });
    const answer = await env.handler(env.payload);
    expect(answer.error?.code).toBe("QUERY_FAILED");
    const opened = env.open(answer);
    expect(opened).toMatchObject({ ok: false, error: { code: "QUERY_FAILED", position: 27, sqlstate: "42P01", message: expect.stringContaining(DB_WORDS) } });
    expect(JSON.stringify(opened)).not.toContain(PASSWORD);
    expect(env.patches).toEqual([]);
  });

  test("an answer too large even for its columns: RESULT_TOO_LARGE; one too large in rows is cut", async () => {
    expect((await answered("run-query", { sealMaxBytes: 32 })).error?.code).toBe("RESULT_TOO_LARGE");
    const env = setup("run-query", { sealMaxBytes: Buffer.byteLength(JSON.stringify({ ok: true, data: ANSWER })) - 1 });
    const opened = env.open(await env.handler(env.payload)) as { ok: true; data: QueryResult };
    expect(opened.data).toMatchObject({ truncated: true });
    expect(opened.data.rows.length).toBeLessThan(2);
  });

  test("an unexpected error is WORKER", async () => {
    const env = setup("run-query", { fail: new Error("boom") });
    expect((await env.handler(env.payload)).error?.code).toBe("WORKER");
  });
});

describe("the execution's time: service-api waits timeout_ms for the answer, and nothing runs once it stopped waiting", () => {
  const withTimeout = (timeout_ms: number) => SPECS.map((spec) => ({ ...spec, annotations: { execution: "sync", persist_result: false, timeout_ms } }));

  test("the database step gets what is left of timeout_ms, less 2 s for the answer to travel back, counted from the earlier of when the action moved and when the delivery arrived", async () => {
    const moved = setup("run-query", { action: { updated_at: ago(1000) } });
    expect((await moved.handler(moved.payload)).error).toBeUndefined();
    expect(ANSWER_MARGIN_MS).toBe(2000);
    expect(moved.timeLeft).toEqual([20000 - 1000 - 2000]);
    // service-api's clock ahead of the worker's: counted from the delivery's arrival, never from later.
    const ahead = setup("run-query", { action: { updated_at: ago(-3000) } });
    expect((await ahead.handler(ahead.payload)).error).toBeUndefined();
    expect(ahead.timeLeft).toEqual([20000 - 2000]);
    const describing = setup("describe-database", { specs: withTimeout(5000), action: { updated_at: ago(500) } });
    expect((await describing.handler(describing.payload)).error).toBeUndefined();
    expect(describing.timeLeft).toEqual([5000 - 500 - 2000]);
  });

  test("nothing left of the execution's time once the connection is resolved: EXECUTION_EXPIRED, and the database is never asked", async () => {
    let clock = NOW;
    // Moved a second ago, 20 s of timeout: 17 s left for the database step when the delivery arrives.
    const late = setup("run-query", { now: () => clock, resolving: () => void (clock += 17_000) });
    const answer = await late.handler(late.payload);
    expect([answer.error?.code, late.ran]).toEqual(["EXECUTION_EXPIRED", []]);
    clock = NOW;
    const inTime = setup("run-query", { now: () => clock, resolving: () => void (clock += 16_999) });
    expect((await inTime.handler(inTime.payload)).error).toBeUndefined();
    expect(inTime.timeLeft).toEqual([1]);
  });

  test("a read that gets no turn on the database while its execution's time lasts answers WORKER_BUSY, not run, in time, and never reaches the database", async () => {
    const holder = await standIn("hold");
    const target = await standIn("drop");
    // One turn, taken by a request to a database that does not answer. The worker's own wait for a turn (8 s) is longer than the execution's 3 s.
    const database = createPostgres({ maxConcurrent: 1, connectTimeoutMs: 8000, deadlineMs: 8000, warn: () => {} });
    const holding = database.query({ ...CONNECTION, ...holder.address }, "SELECT 1", 1).catch(() => {});
    // The turn comes back after the execution's time is up, as it would from a long request.
    const late = setTimeout(holder.release, 3500);
    try {
      const started = Date.now();
      const answers = await Promise.all((["run-query", "describe-database"] as const).map((slug) => answered(slug, { specs: withTimeout(3000), action: { updated_at: new Date().toISOString() }, database, connection: { ...CONNECTION, ...target.address }, now: Date.now })));
      // service-api waits 3 s; the answer leaves with time to travel back.
      expect({ errors: answers.map((answer) => answer.error), inTime: Date.now() - started < 2000, reached: target.reached() }).toEqual({ errors: Array(2).fill({ code: "WORKER_BUSY", not_run: true }), inTime: true, reached: 0 });
    } finally {
      clearTimeout(late);
      holder.release();
      await holding;
      await holder.close();
      await target.close();
    }
  }, 10_000);

  test("a read still running when its execution's time is up is stopped then: QUERY_TIMEOUT, in time", async () => {
    const target = await standIn("hold");
    // The worker's own limits (4 s to connect, 8 s in all) are longer than the execution's 3 s.
    const database = createPostgres({ connectTimeoutMs: 4000, deadlineMs: 8000, warn: () => {} });
    try {
      const env = setup("run-query", { specs: withTimeout(3000), action: { updated_at: new Date().toISOString() }, database, connection: { ...CONNECTION, ...target.address }, now: Date.now });
      const started = Date.now();
      const answer = await env.handler(env.payload);
      expect({ error: answer.error, inTime: Date.now() - started < 2000, reached: target.reached() }).toEqual({ error: { code: "QUERY_TIMEOUT" }, inTime: true, reached: 1 });
    } finally {
      await target.close();
    }
  }, 10_000);
});

describe("what leaves the worker", () => {
  test("the log and the clear code never hold the statement, the rows, the database's words, the reply key or the password", async () => {
    const clear: string[] = [];
    for (const options of [{}, { fail: new QueryError(`${DB_WORDS} ${PASSWORD}`, 400, "QUERY_FAILED") }, { granted: false }, { notification: { requested_by: "user-8" } }] as Options[]) {
      const env = setup("run-query", options);
      const answer = await env.handler(env.payload);
      clear.push(JSON.stringify(answer.error ?? {}), ...env.logged);
      expect(JSON.stringify(answer)).not.toContain(PASSWORD);
      expect(env.logged.join("\n")).toContain("[sql-browser]");
      expect(env.logged.join("\n")).not.toContain(env.client.replyKey);
    }
    for (const word of ["needle-0001", "marker_table", ROW_VALUE, PASSWORD]) expect(clear.join("\n")).not.toContain(word);
  });

  test("the durable read route leaves a sync action alone, its result persisted or not: it runs only through its execute call", async () => {
    for (const annotations of [SYNC, { execution: "sync" }]) {
      const env = setup("run-query", { action: { status: "pending", results: {} }, specs: SPECS.map((spec) => ({ ...spec, annotations })) });
      const outcome = await env.durable({ ...env.payload, action: "service:action:create" });
      expect(outcome).toMatchObject({ status: "ignored", code: "ACTION_IS_SYNC" });
      expect(env.patches).toEqual([]);
      expect(env.ran).toEqual([]);
    }
  });

  test("so does run-statement, for a specification declared sync", async () => {
    const specs = SPECS.map((spec) => (spec.slug === "run-statement" ? { ...spec, annotations: SYNC } : spec));
    const env = setup("run-statement", { action: { status: "pending" }, specs });
    const outcome = await env.statement({ ...env.payload, action: "service:action:create" });
    expect(outcome).toMatchObject({ status: "ignored", message: expect.stringContaining("ACTION_IS_SYNC") });
    expect(env.patches).toEqual([]);
    expect(env.ran).toEqual([]);
  });
});

describe("the pieces", () => {
  test("which payloads are executions; every code this worker answers has the wire form", () => {
    expect(isSyncPayload({ action: EXECUTE_ACTION })).toBe(true);
    for (const action of ["service:action:create", "service:action:update", undefined]) expect(isSyncPayload({ action, specification: { slug: "run-query" } })).toBe(false);
    for (const code of ["ACTION_NOT_IN_PROGRESS", "NOT_ACTION_CREATOR", "NOT_A_READ_ACTION", "ACTION_NOT_SYNC", "EXECUTION_EXPIRED", "LINK_NOT_READY", "ALREADY_TAKEN", "WORKER_BUSY", "QUERY_TIMEOUT", "QUERY_FAILED", "WRITE_STATEMENT", "DESTRUCTIVE_STATEMENT", "RESULT_TOO_LARGE", "WORKER"]) expect(WIRE_CODE.test(code)).toBe(true);
  });
});
