import { describe, expect, test } from "bun:test";
import type { DatabaseConnection } from "../src/connection";
import { type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError, type Specification } from "../src/platform";
import { type Database, type DatabaseDescription, QueryError, type QueryResult, type RequestOptions, type TransactionMode, createPostgres } from "../src/postgres";
import { CommandError, SYNC_TIMEOUT_DEFAULT_MS } from "../src/protocol";
import { createReadActionHandler } from "../src/readAction";
import { type SealedPayload, createReplyKey, openSealed } from "../src/seal";
import { createStatementHandler } from "../src/statement";
import { ANSWER_MARGIN_MS, CLOSE_TIMEOUT_MS, EXECUTE_ACTION, type SyncAnswer, WIRE_CODE, createSyncActionHandler, isSyncPayload } from "../src/syncAction";
import { standIn } from "./standIn";

// The reads as synchronous link actions (syncAction.ts): service-api reserves the pending action for an
// execution, stores the execute call's input on it (results.execution_input), and delivers its
// identifiers synchronously; the worker reads the action back, verifies it, claims it with a turn on the
// database in hand, runs it, closes it and answers on stdout, sealed to the action's reply key.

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
/** The worker's clock in every test; the execution started a second before. */
const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const withTimeout = (timeout_ms: number) => SPECS.map((spec) => ({ ...spec, annotations: { ...SYNC, timeout_ms } }));
/** What the execute call stores on the action: its input, and when its time ends. */
const held = (replyKey: unknown, expiresAt: number = NOW - 1000 + SYNC.timeout_ms) => ({ execution_input: { reply_key: replyKey }, execution_expires_at: new Date(expiresAt).toISOString() });
const BUSY = new QueryError("nothing ran, try again", 429, "WORKER_BUSY");
const CLAIM: LinkActionReport = { status: "in_progress" };
/** How a call to service-api ends without telling whether it was stored. */
const UNCLEAR = [new PlatformError("PATCH answered HTTP 502", 502), new TypeError("fetch failed"), new DOMException("The operation timed out.", "TimeoutError")];
const closed = (code?: string): LinkActionReport => (code === undefined ? { status: "success" } : { status: "failed", results: { error: { code } } });

type Slug = "run-query" | "describe-database" | "run-statement";

interface Options {
  link?: Link;
  /** Fields of the stored action that differ from a pending run-query of `user-7`, held for a second by the execute call's reply key. */
  action?: Partial<LinkAction>;
  /** Fields of the delivery that differ from the identifiers service-api sends for that action. */
  notification?: Record<string, unknown>;
  specs?: Specification[];
  /** What service-api answers when the list is read again, past the cache; `specs` when not set. */
  freshSpecs?: Specification[];
  granted?: boolean;
  /** What the database step ends with once it had its turn, after the claim. */
  fail?: Error;
  /** The database step ends with it before it has a turn. */
  noTurn?: Error;
  /** What service-api does with the worker's nth PATCH, given up after `timeoutMs`, in place of accepting it. */
  moving?: (report: LinkActionReport, attempt: number, timeoutMs: number) => void | Promise<void>;
  /** What becomes of the answer to the worker's nth PATCH, once accepted. */
  answering?: (report: LinkActionReport, attempt: number) => void;
  /** What service-api does with the worker's nth read of the action, in place of answering it. */
  reading?: (attempt: number, stored: LinkAction) => void;
  /** Fields of the action the claim returns that differ from the stored ones. */
  claimed?: Partial<LinkAction>;
  /** A service-api read that fails: `action`, `link`, `specifications` or `authz`. */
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
  const results = held(client.replyKey);
  const stored: LinkAction = { id: "act-1", link_id: "lnk-1", status: "pending", specification_id: specificationId, created_by: "user-7", parameters, results, ...options.action };
  const seen: string[] = [];
  const asked: Array<{ user: string; permission: string; nrn: string }> = [];
  const patches: unknown[] = [];
  /** The sync route's PATCHes, as sent. */
  const moves: LinkActionReport[] = [];
  /** The order of the turn, the PATCHes and the database. */
  const steps: string[] = [];
  const fail = (what: string) => {
    if (options.failing === what) throw new PlatformError(`${what} answered HTTP 503`);
  };
  const platform = {
    getLinkAction: async () => {
      seen.push("action");
      fail("action");
      options.reading?.(seen.filter((read) => read === "action").length, stored);
      return structuredClone(stored);
    },
    getLink: async () => (seen.push("link"), fail("link"), options.link ?? LINK),
    listLinkActionSpecifications: async (_id: string, list?: { fresh?: boolean }) => {
      seen.push(list?.fresh ? "specifications (fresh)" : "specifications");
      fail("specifications");
      return (list?.fresh ? options.freshSpecs : undefined) ?? options.specs ?? SPECS;
    },
    isActionGranted: async (user: string, permission: string, nrn: string) => {
      fail("authz");
      asked.push({ user, permission, nrn });
      return options.granted ?? true;
    },
    updateLinkAction: async (...args: unknown[]) => void patches.push(args),
    // As service-api: the claim only from `pending`, the close only from `in_progress`, whose results replace the stored ones.
    moveLinkAction: async (_link: string, _action: string, report: LinkActionReport, timeoutMs: number) => {
      steps.push(report.status!);
      moves.push(report);
      const attempt = moves.length;
      await options.moving?.(report, attempt, timeoutMs);
      if (stored.status !== (report.status === "in_progress" ? "pending" : "in_progress")) throw new PlatformError("PATCH answered HTTP 409", 409);
      stored.status = report.status;
      if (report.status !== "in_progress") stored.results = report.results ?? {};
      options.answering?.(report, attempt);
      if (report.status === "in_progress") return structuredClone({ ...stored, ...options.claimed });
      return structuredClone(stored);
    },
  } as unknown as Platform;
  const ran: Array<{ sql?: string; limit?: number; mode?: TransactionMode }> = [];
  /** The time left each request was given (RequestOptions.timeLeftMs). */
  const timeLeft: Array<number | undefined> = [];
  /** The turn, as postgres.ts grants it. */
  const turn = async ({ timeLeftMs, onTurn }: RequestOptions = {}) => {
    timeLeft.push(timeLeftMs);
    if (options.noTurn) throw options.noTurn;
    steps.push("turn");
    await onTurn?.(timeLeftMs!);
    steps.push("database");
  };
  const fake: Database = {
    async describe(_connection, requestOptions) {
      await turn(requestOptions);
      ran.push({});
      if (options.fail) throw options.fail;
      return DESCRIPTION;
    },
    async query(_connection, sql, limit, mode, requestOptions) {
      await turn(requestOptions);
      ran.push({ sql, limit, mode });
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
  /** The worker's waits move its clock, and take no time. */
  let slept = 0;
  const clock = () => (options.now ?? (() => NOW))() + slept;
  const deps = { platform, database, resolveConnection, log: (text: string) => void logged.push(text), ...(options.sealMaxBytes ? { sealMaxBytes: options.sealMaxBytes } : {}) };
  const handler = createSyncActionHandler({ ...deps, now: clock, sleep: async (ms) => void (slept += ms) });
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
    execution_expires_at: stored.results?.execution_expires_at,
    specification: { id: specificationId, slug },
    link: { id: "lnk-1", entity_nrn: NRN, specification: { id: "ls-1", slug: "database-user" } },
    service: { id: "svc-1", specification: { id: "spec-pg", slug: "postgres-db" } },
    ...options.notification,
  };
  const open = (answer: SyncAnswer, privateKey = client.privateKey, actionId = "act-1"): SealedPayload => openSealed(answer.sealed!, privateKey, actionId);
  return { handler, durable, statement, payload, stored, seen, asked, patches, moves, steps, ran, timeLeft, logged, clock, open, client };
}

/** One setup's own delivery, answered. */
async function answered(slug: Slug = "run-query", options: Options = {}): Promise<SyncAnswer> {
  const env = setup(slug, options);
  return env.handler(env.payload);
}

describe("an execution the worker answers", () => {
  test("run-query: the stored statement and limit, READ ONLY, sealed to the action's reply key; the action ends success, with nothing of the answer", async () => {
    const env = setup();
    const answer = await env.handler(env.payload);
    expect(Object.keys(answer)).toEqual(["sealed"]);
    expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
    expect(env.ran).toEqual([{ sql: SQL, limit: 50, mode: "read" }]);
    expect(env.asked).toEqual([{ user: "user-7", permission: "service:link:read", nrn: NRN }]);
    expect(env.patches).toEqual([]);
    expect(env.moves).toEqual([CLAIM, closed()]);
    expect(env.stored).toMatchObject({ status: "success", results: {} });
    expect(env.seen).toEqual(["action", "link", "specifications"]);
  });

  test("describe-database: the schemas, sealed", async () => {
    const env = setup("describe-database");
    const answer = await env.handler(env.payload);
    expect(env.open(answer)).toEqual({ ok: true, data: DESCRIPTION });
    expect(env.patches).toEqual([]);
    expect(env.moves).toEqual([CLAIM, closed()]);
  });

  test("the claim comes with the turn in hand and before the database, the close before the answer", async () => {
    for (const [fail, end] of [[undefined, "success"], [new QueryError(DB_WORDS, 400), "failed"]] as const) {
      let release!: () => void;
      const closing = new Promise<void>((resolve) => (release = resolve));
      const env = setup("run-query", { fail, moving: (report) => (report.status === "in_progress" ? undefined : closing) });
      const answer = env.handler(env.payload).then(() => void env.steps.push("answer"));
      await Bun.sleep(5);
      expect(env.steps).toEqual(["turn", "in_progress", "database", end]);
      release();
      await answer;
      expect(env.steps).toEqual(["turn", "in_progress", "database", end, "answer"]);
    }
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

describe("the claim and the close", () => {
  test("the same delivery twice at once in this process: the second is ALREADY_TAKEN, the code alone", async () => {
    const env = setup();
    const [first, second] = await Promise.all([env.handler(env.payload), env.handler(env.payload)]);
    expect([first.error, second]).toEqual([undefined, { error: { code: "ALREADY_TAKEN" } }]);
    expect(env.ran).toHaveLength(1);
    expect(env.seen).toEqual(["action", "link", "specifications"]);
  });

  test("a claim service-api refuses (409) runs nothing and closes nothing: CLAIM_LOST, the code alone", async () => {
    for (const slug of ["run-query", "describe-database"] as const) {
      const env = setup(slug, { moving: () => { throw new PlatformError("PATCH answered HTTP 409", 409); } });
      expect(await env.handler(env.payload)).toEqual({ error: { code: "CLAIM_LOST" } });
      expect([env.ran, env.moves]).toEqual([[], [CLAIM]]);
    }
  });

  test("a late delivery of an earlier execution claims nothing, and the execution that holds the action runs, whichever comes first", async () => {
    for (const lateFirst of [true, false]) {
      const env = setup();
      const late = { ...env.payload, execution_expires_at: new Date(NOW - 1000).toISOString() };
      const [first, second] = await Promise.all((lateFirst ? [late, env.payload] : [env.payload, late]).map((payload) => env.handler(payload)));
      const [refused, answer] = lateFirst ? [first!, second!] : [second!, first!];
      expect(refused).toEqual({ error: { code: "EXECUTION_EXPIRED" } });
      expect(env.open(answer)).toEqual({ ok: true, data: ANSWER });
      expect([env.moves, env.ran.length, env.stored.status]).toEqual([[CLAIM, closed()], 1, "success"]);
    }
  });

  test("a claim service-api refuses in any other way (4xx) runs nothing, and is not tried again", async () => {
    const env = setup("run-query", { moving: () => { throw new PlatformError("may not be updated", 403, "FORBIDDEN"); } });
    expect(await env.handler(env.payload)).toEqual({ error: { code: "FORBIDDEN" } });
    expect([env.ran, env.moves, env.seen]).toEqual([[], [CLAIM], ["action", "link", "specifications"]]);
  });

  test("a claim stored whose answer was lost: the action read again says it is this execution's, and the read runs with what that read holds", async () => {
    for (const error of UNCLEAR) {
      const other = createReplyKey();
      const env = setup("run-query", {
        answering: (report) => { if (report.status === "in_progress") throw error; },
        // The reads after the claim: two that fail, then the action.
        reading: (attempt, stored) => {
          if (attempt === 2 || attempt === 3) throw error;
          if (attempt === 4) stored.results = held(other.replyKey);
        },
      });
      expect(env.open(await env.handler(env.payload), other.privateKey)).toEqual({ ok: true, data: ANSWER });
      expect([env.moves, env.ran.length, env.stored.status]).toEqual([[CLAIM, closed()], 1, "success"]);
      expect(env.steps).toEqual(["turn", "in_progress", "database", "success"]);
    }
    // The same for a refusal that ends the action.
    const refused = setup("run-query", { granted: false, answering: (report) => { if (report.status === "in_progress") throw UNCLEAR[0]; } });
    expect((await refused.handler(refused.payload)).error).toEqual({ code: "LINK_ACCESS_DENIED" });
    expect(refused.moves).toEqual([CLAIM, closed("LINK_ACCESS_DENIED")]);
  });

  test("a claim that was not stored, the action still pending for this execution, is made again", async () => {
    for (const error of UNCLEAR) {
      const env = setup("run-query", { moving: (_report, attempt) => { if (attempt <= 2) throw error; } });
      expect(env.open(await env.handler(env.payload))).toEqual({ ok: true, data: ANSWER });
      expect([env.moves, env.ran.length]).toEqual([[CLAIM, CLAIM, CLAIM, closed()], 1]);
    }
  });

  test("a claim made again and refused (409): the first one, stored after the action was read, is this execution's; otherwise CLAIM_LOST", async () => {
    let env: ReturnType<typeof setup>;
    const moving = (stored: boolean) => (report: LinkActionReport, attempt: number) => {
      if (attempt === 1) throw UNCLEAR[0];
      if (report.status !== "in_progress") return;
      if (stored) env.stored.status = "in_progress";
      throw new PlatformError("PATCH answered HTTP 409", 409);
    };
    env = setup("run-query", { moving: moving(true) });
    expect(env.open(await env.handler(env.payload))).toEqual({ ok: true, data: ANSWER });
    expect(env.moves).toEqual([CLAIM, CLAIM, closed()]);
    env = setup("run-query", { moving: moving(false) });
    expect(await env.handler(env.payload)).toEqual({ error: { code: "CLAIM_LOST" } });
    expect([env.moves, env.ran]).toEqual([[CLAIM, CLAIM], []]);
  });

  test("an unclear claim of an action another execution holds, or that ended, is CLAIM_LOST: nothing runs and nothing is closed", async () => {
    for (const now of [{ status: "in_progress", results: held("x", NOW + 60_000) }, { status: "pending", results: held("x", NOW + 60_000) }, { status: "pending", results: {} }, { status: "success", results: {} }, { status: "cancelled" }] as Array<Partial<LinkAction>>) {
      const env = setup("run-query", { moving: () => { throw UNCLEAR[0]; }, reading: (attempt, stored) => { if (attempt === 2) Object.assign(stored, now); } });
      expect(await env.handler(env.payload)).toEqual({ error: { code: "CLAIM_LOST" } });
      expect([env.moves, env.ran]).toEqual([[CLAIM], []]);
    }
  });

  test("an unclear claim whose action cannot be read again, or claimed, in the time left runs nothing: PLATFORM, in time", async () => {
    for (const error of UNCLEAR) {
      for (const reading of [(attempt: number) => { if (attempt > 1) throw error; }, undefined]) {
        const env = setup("run-query", { reading, moving: () => { throw error; } });
        expect(await env.handler(env.payload)).toEqual({ error: { code: "PLATFORM" } });
        expect(env.ran).toEqual([]);
        expect((reading ? env.seen : env.moves).length).toBeGreaterThan(10);
        // The database step's time: 16 s.
        expect(env.clock() - NOW).toBeWithin(14_000, 16_000);
      }
    }
  });

  test("the answer is sealed to the key the claim returned", async () => {
    const other = createReplyKey();
    const env = setup("run-query", { claimed: { results: held(other.replyKey) } });
    const answer = await env.handler(env.payload);
    expect(env.open(answer, other.privateKey)).toEqual({ ok: true, data: ANSWER });
    expect(() => env.open(answer)).toThrow();
  });

  test("a claim that returns other parameters, or no usable key, runs nothing and closes the action", async () => {
    for (const claimed of [{ parameters: { sql: "select 'other'", limit: 50 } }, { parameters: { sql: SQL, limit: 51 } }, { parameters: null }, { results: {} }, { results: held("A".repeat(43)) }] as Array<Partial<LinkAction>>) {
      const env = setup("run-query", { claimed });
      expect((await env.handler(env.payload)).error).toEqual({ code: "BAD_REQUEST" });
      expect([env.ran, env.moves]).toEqual([[], [CLAIM, closed("BAD_REQUEST")]]);
    }
  });

  test("a close that gets no answer, or a 5xx, is tried again until it is stored: service-api away for 3 s; the read runs once", async () => {
    for (const error of UNCLEAR) {
      for (const fail of [undefined, new QueryError(DB_WORDS, 400)]) {
        const env: ReturnType<typeof setup> = setup("run-query", { fail, moving: (report) => { if (report.status !== "in_progress" && env.clock() < NOW + 3000) throw error; } });
        expect(env.open(await env.handler(env.payload))).toMatchObject(fail ? { ok: false, error: { code: "QUERY_FAILED" } } : { ok: true, data: ANSWER });
        expect([env.stored.status, env.ran.length]).toEqual([fail ? "failed" : "success", 1]);
        expect(env.moves.slice(1)).toEqual(Array(env.moves.length - 1).fill(closed(fail && "QUERY_FAILED")));
        expect(env.clock() - NOW).toBeWithin(3000, 4001);
        expect(env.logged.join("\n")).not.toContain("could not be closed");
      }
    }
  });

  test("a close that cannot be made is logged, and the answer goes out all the same, in time; a refused one (4xx) is not tried again", async () => {
    for (const [error, refused] of [...UNCLEAR.map((unclear) => [unclear, false]), [new PlatformError("PATCH answered HTTP 409", 409), true], [new PlatformError("PATCH answered HTTP 400", 400), true]] as Array<[Error, boolean]>) {
      for (const fail of [undefined, new QueryError(DB_WORDS, 400)]) {
        const env = setup("run-query", { fail, moving: (report) => { if (report.status !== "in_progress") throw error; } });
        const opened = env.open(await env.handler(env.payload));
        expect(opened).toMatchObject(fail ? { ok: false, error: { code: "QUERY_FAILED" } } : { ok: true, data: ANSWER });
        expect([env.stored.status, env.ran.length]).toEqual(["in_progress", 1]);
        expect(env.logged.join("\n")).toContain("could not be closed");
        // The execution ends 20 s from now, and the answer needs 2 s to travel back.
        if (refused) expect([env.moves.length, env.clock()]).toEqual([2, NOW]);
        else expect(env.clock() - NOW).toBeWithin(16_000, 18_000);
      }
    }
  });

  test("the last try of a close that hangs takes only what is left of the time to answer", async () => {
    let clock = NOW;
    const tries: number[] = [];
    const env = setup("run-query", {
      now: () => clock,
      moving: (report, _attempt, timeoutMs) => {
        if (report.status === "in_progress") return;
        tries.push(timeoutMs);
        clock += timeoutMs;
        throw new TypeError("timed out");
      },
      // 5 s left to close when the delivery arrives.
      specs: withTimeout(5000 + ANSWER_MARGIN_MS),
    });
    expect((await env.handler(env.payload)).error).toBeUndefined();
    expect(tries).toEqual([2000, 2000, 400]);
    expect(env.clock()).toBe(NOW + 5000);
  });
});

describe("how an execution that failed leaves the action", () => {
  test("no turn on the database: never claimed; the same action, executed again with a new reply key, runs and succeeds", async () => {
    for (const [slug, data] of [["run-query", ANSWER], ["describe-database", DESCRIPTION]] as Array<[Slug, unknown]>) {
      let clock = NOW;
      const options: Options = { noTurn: BUSY, now: () => clock };
      const env = setup(slug, options);
      const busy = await env.handler(env.payload);
      expect(busy.error).toEqual({ code: "WORKER_BUSY" });
      expect(env.open(busy)).toEqual({ ok: false, error: { status: 429, code: "WORKER_BUSY", message: "nothing ran, try again" } });
      expect([env.stored.status, env.moves, env.ran]).toEqual(["pending", [], []]);

      // An hour later, long past the first execution's time.
      clock += 3_600_000;
      const next = createReplyKey();
      env.stored.results = held(next.replyKey, clock + SYNC.timeout_ms);
      options.noTurn = undefined;
      const answer = await env.handler({ ...env.payload, execution_expires_at: env.stored.results.execution_expires_at });
      expect(env.open(answer, next.privateKey)).toEqual({ ok: true, data });
      expect(() => env.open(answer)).toThrow();
      expect(env.moves).toEqual([CLAIM, closed()]);
    }
  });

  test("before the claim, what another execution may not find is left `pending`", async () => {
    const cases: Array<[string, Options]> = [
      ["WORKER_BUSY", { noTurn: BUSY }],
      ["EXECUTION_EXPIRED", { specs: withTimeout(ANSWER_MARGIN_MS + CLOSE_TIMEOUT_MS) }],
      ["LINK_NOT_READY", { link: { ...LINK, status: "deleting" } }],
      ["LINK_NOT_READY", { resolving: () => { throw new CommandError("no database address yet", 409, "LINK_NOT_READY"); } }],
      ["PLATFORM", { resolving: () => { throw new PlatformError("answered HTTP 503"); } }],
      ["WORKER", { resolving: () => { throw new Error("boom"); } }],
      ["PERMISSION_CHECK_FAILED", { failing: "authz" }],
      ["BAD_REQUEST", { action: { results: held("short") } }],
    ];
    for (const [code, options] of cases) {
      const env = setup("run-query", options);
      expect([(await env.handler(env.payload)).error, env.stored.status, env.moves, env.ran]).toEqual([{ code }, "pending", [], []]);
    }
  });

  test("before the claim, what every execution would find claims the action and ends it failed, with the code alone", async () => {
    const cases: Array<[string, Options]> = [
      ["BAD_REQUEST", { action: { parameters: { sql: "" } } }],
      ["LINK_ACCESS_DENIED", { granted: false }],
      ["WRITE_STATEMENT", { action: { parameters: { sql: "insert into t values (1)" } } }],
      ["DESTRUCTIVE_STATEMENT", { action: { parameters: { sql: "delete from t" } } }],
      ["SERVICE_NOT_SUPPORTED", { resolving: () => { throw new CommandError("another service", 422, "SERVICE_NOT_SUPPORTED"); } }],
    ];
    for (const [code, options] of cases) {
      const env = setup("run-query", options);
      const answer = await env.handler(env.payload);
      expect([answer.error, env.moves, env.ran]).toEqual([{ code }, [CLAIM, closed(code)], []]);
      expect(env.stored).toMatchObject({ status: "failed", results: { error: { code } } });
      expect(env.open(answer)).toMatchObject({ ok: false, error: { code } });
      // Out of time, or refused the claim: said as such, and not closed.
      const late = setup("run-query", { ...options, specs: withTimeout(ANSWER_MARGIN_MS + CLOSE_TIMEOUT_MS) });
      expect([(await late.handler(late.payload)).error, late.moves]).toEqual([{ code: "EXECUTION_EXPIRED" }, []]);
      const lost = setup("run-query", { ...options, moving: () => { throw new PlatformError("PATCH answered HTTP 409", 409); } });
      expect([await lost.handler(lost.payload), lost.moves]).toEqual([{ error: { code: "CLAIM_LOST" } }, [CLAIM]]);
    }
  });

  test("after the claim, every failure ends it failed, with the code alone", async () => {
    for (const code of ["QUERY_FAILED", "QUERY_TIMEOUT", "QUERY_CANCELED", "SEVERAL_STATEMENTS", "DATABASE_UNREACHABLE", "ROLE_NOT_SUPPORTED", "ROLE_CHECK_FAILED", "RESULT_TOO_LARGE"]) {
      const env = setup("run-query", { fail: new QueryError(`${DB_WORDS} ${PASSWORD}`, 400, code, 27, "42P01") });
      expect((await env.handler(env.payload)).error).toEqual({ code });
      expect(env.moves).toEqual([CLAIM, closed(code)]);
    }
    const unexpected = setup("run-query", { fail: new Error("boom") });
    await unexpected.handler(unexpected.payload);
    expect(unexpected.moves).toEqual([CLAIM, closed("WORKER")]);
    const large = setup("run-query", { sealMaxBytes: 32 });
    await large.handler(large.payload);
    expect(large.moves).toEqual([CLAIM, closed("RESULT_TOO_LARGE")]);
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
      { reply_key: replyKey },
      { execution_input: null },
      { execution_input: replyKey },
      { execution_input: [replyKey] },
      { execution_input: {} },
      ...[null, 7, "", "short", [replyKey], `${"A".repeat(43)}=`, `${"A".repeat(42)}+`, replyKey.slice(1)].map((reply_key) => ({ execution_input: { reply_key } })),
      // A low-order point: well formed, but nothing can be sealed to it.
      { execution_input: { reply_key: "A".repeat(43) } },
    ];
    for (const variant of variants) {
      const results = variant && { ...held(replyKey), execution_input: undefined, ...variant };
      const env = setup("run-query", { action: { results } });
      expect([JSON.stringify(results), await env.handler(env.payload)]).toEqual([JSON.stringify(results), { error: { code: "BAD_REQUEST" } }]);
      expect(env.asked).toEqual([]);
      expect(env.ran).toEqual([]);
      expect(env.moves).toEqual([]);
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

describe("refusals while verifying: the code alone; nothing runs, and the action is neither claimed nor closed", () => {
  const refused = async (slug: Slug, options: Options) => {
    const env = setup(slug, options);
    const answer = await env.handler(env.payload);
    // The code alone: nothing sealed, and no message beside it.
    expect(answer).toEqual({ error: { code: expect.stringMatching(WIRE_CODE) } });
    expect(env.ran).toEqual([]);
    expect([env.patches, env.moves]).toEqual([[], []]);
    expect(env.asked).toEqual([]);
    return { env, answer };
  };

  test("an action that is not pending: an approval holds it, another run has it, or it ended", async () => {
    for (const status of ["in_progress", "pending_create", "success", "failed", "cancelled", undefined]) {
      const { env, answer } = await refused("run-query", { action: { status } });
      expect([status, answer.error?.code]).toEqual([status, "ACTION_NOT_PENDING"]);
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

  test("an action no execution holds", async () => {
    for (const results of [undefined, null, {}, { execution_input: held("x").execution_input }, { ...held("x"), execution_expires_at: 7 }]) {
      expect((await refused("run-query", { action: { results } })).answer.error?.code).toBe("EXECUTION_EXPIRED");
    }
  });

  test("an execution that is not the one that holds the action, by the very string stored, or that the delivery does not name", async () => {
    const { execution_expires_at: stored } = held("x");
    for (const execution_expires_at of [undefined, null, "", Date.parse(stored), stored.replace("Z", "+00:00"), new Date(Date.parse(stored) + 1).toISOString()]) {
      expect((await refused("run-query", { notification: { execution_expires_at } })).answer.error?.code).toBe("EXECUTION_EXPIRED");
    }
  });

  test("a link that is not open, or names no specification", async () => {
    for (const link of [{ ...LINK, status: "deleting" }, { ...LINK, status: undefined }, { ...LINK, specification_id: undefined }]) {
      expect((await refused("run-query", { link })).answer.error?.code).toBe("LINK_NOT_READY");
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
  test("the database step gets what is left of the timeout from the delivery's arrival, less 2 s for the close and 2 s for the answer to travel back", async () => {
    expect([ANSWER_MARGIN_MS, CLOSE_TIMEOUT_MS]).toEqual([2000, 2000]);
    const env = setup();
    expect((await env.handler(env.payload)).error).toBeUndefined();
    expect(env.timeLeft).toEqual([20000 - 4000]);
    // A specification that names no timeout has service-api's default.
    const unnamed = setup("run-query", { specs: SPECS.map((spec) => ({ ...spec, annotations: { execution: "sync", persist_result: false } })) });
    expect((await unnamed.handler(unnamed.payload)).error).toBeUndefined();
    expect(unnamed.timeLeft).toEqual([SYNC_TIMEOUT_DEFAULT_MS - 4000]);
  });

  test("the worker's clock 17 s ahead of service-api's, or behind it, changes nothing: the same time for the read and for the close", async () => {
    for (const skew of [17_000, -17_000]) {
      for (const slug of ["run-query", "describe-database"] as const) {
        const env = setup(slug, { now: () => NOW + skew });
        expect(env.open(await env.handler(env.payload))).toMatchObject({ ok: true });
        expect([env.timeLeft, env.moves]).toEqual([[20000 - 4000], [CLAIM, closed()]]);
        const away = setup(slug, { now: () => NOW + skew, moving: (report) => { if (report.status !== "in_progress") throw UNCLEAR[0]; } });
        expect(away.open(await away.handler(away.payload))).toMatchObject({ ok: true });
        expect(away.clock() - NOW - skew).toBeWithin(16_000, 18_000);
      }
    }
  });

  test("nothing left of the execution's time once the connection is resolved: EXECUTION_EXPIRED, never claimed, and the database is never asked", async () => {
    let clock = NOW;
    // 16 s for the database step when the delivery arrives.
    const late = setup("run-query", { now: () => clock, resolving: () => void (clock += 16_000) });
    const answer = await late.handler(late.payload);
    expect([answer.error?.code, late.ran, late.moves]).toEqual(["EXECUTION_EXPIRED", [], []]);
    clock = NOW;
    const inTime = setup("run-query", { now: () => clock, resolving: () => void (clock += 15_999) });
    expect((await inTime.handler(inTime.payload)).error).toBeUndefined();
    expect(inTime.timeLeft).toEqual([1]);
  });

  test("a read that gets no turn on the database while its execution's time lasts answers WORKER_BUSY in time, unclaimed, and never reaches the database", async () => {
    const holder = await standIn("hold");
    const target = await standIn("drop");
    // One turn, taken by a request to a database that does not answer. The worker's own wait for a turn (8 s) is longer than the execution's 5 s.
    const database = createPostgres({ maxConcurrent: 1, connectTimeoutMs: 8000, deadlineMs: 8000, warn: () => {} });
    const holding = database.query({ ...CONNECTION, ...holder.address }, "SELECT 1", 1).catch(() => {});
    // The turn comes back after the execution's time is up, as it would from a long request.
    const late = setTimeout(holder.release, 3500);
    try {
      const started = Date.now();
      const envs = (["run-query", "describe-database"] as const).map((slug) => setup(slug, { specs: withTimeout(5000), database, connection: { ...CONNECTION, ...target.address }, now: Date.now }));
      const answers = await Promise.all(envs.map((env) => env.handler(env.payload)));
      // service-api waits 5 s; the answer leaves with time to travel back.
      expect({ errors: answers.map((answer) => answer.error), moves: envs.flatMap((env) => env.moves), inTime: Date.now() - started < 2000, reached: target.reached() }).toEqual({ errors: Array(2).fill({ code: "WORKER_BUSY" }), moves: [], inTime: true, reached: 0 });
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
    // The worker's own limits (4 s to connect, 8 s in all) are longer than the execution's 5 s.
    const database = createPostgres({ connectTimeoutMs: 4000, deadlineMs: 8000, warn: () => {} });
    try {
      const env = setup("run-query", { specs: withTimeout(5000), database, connection: { ...CONNECTION, ...target.address }, now: Date.now });
      const started = Date.now();
      const answer = await env.handler(env.payload);
      expect({ error: answer.error, moves: env.moves, inTime: Date.now() - started < 2000, reached: target.reached() }).toEqual({ error: { code: "QUERY_TIMEOUT" }, moves: [CLAIM, closed("QUERY_TIMEOUT")], inTime: true, reached: 1 });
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
    for (const code of ["ACTION_NOT_PENDING", "CLAIM_LOST", "NOT_ACTION_CREATOR", "NOT_A_READ_ACTION", "ACTION_NOT_SYNC", "EXECUTION_EXPIRED", "LINK_NOT_READY", "ALREADY_TAKEN", "WORKER_BUSY", "QUERY_TIMEOUT", "QUERY_FAILED", "WRITE_STATEMENT", "DESTRUCTIVE_STATEMENT", "RESULT_TOO_LARGE", "WORKER"]) expect(WIRE_CODE.test(code)).toBe(true);
  });
});
