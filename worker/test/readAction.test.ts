import { describe, expect, test } from "bun:test";
import type { DatabaseConnection } from "../src/connection";
import { type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError, type Specification } from "../src/platform";
import { type Database, type DatabaseDescription, QueryError, type QueryResult, type TransactionMode } from "../src/postgres";
import { LINK_PERMISSION, createReadActionHandler, fitRows, isReadActionPayload } from "../src/readAction";
import { type Sealed, type SealedPayload, createReplyKey, openSealed } from "../src/seal";

// The read actions as the worker answers them, against service-api and a database that are fakes:
// what it reads back, what it claims and reports, what it seals, and what it leaves in clear.

const NRN = "organization=1:account=2:namespace=3:application=4";
const LINK: Link = { id: "lnk-1", status: "active", specification_id: "ls-1", entity_nrn: NRN };
const SPECS = [
  { id: "as-describe", slug: "describe-database" },
  { id: "as-query", slug: "run-query" },
  { id: "as-run", slug: "run-statement" },
];
const SPEC_OF = { "describe-database": "as-describe", "run-query": "as-query" } as const;
// Distinctive values: none may appear in clear (results, messages, the log).
const PASSWORD = "s3cret-Example-0001";
const SQL = "select secret_column from private_notes where marker = 'needle-0001'";
const ROW_VALUE = "row-value-0002";
const DB_WORDS = 'relation "private_notes" does not exist';
const CONNECTION: DatabaseConnection = { host: "db", port: 5432, database: "shop", user: "app", password: PASSWORD, ssl: false };
const ANSWER: QueryResult = { columns: [{ name: "secret_column", type: "text" }], rows: [[ROW_VALUE], ["second"]], row_count: 2, truncated: false, cut_cells: [], elapsed_ms: 4, command: "SELECT" };
const DESCRIPTION: DatabaseDescription = { engine: "postgresql", database: "shop", schemas: [{ name: "public", tables: [{ name: "private_notes", kind: "table", columns: [{ name: "secret_column", type: "text", nullable: true }] }] }], truncated: false };

const isRecord = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);
/** A deep merge, as service-api applies a report's results: objects deep, the rest replaced. */
function merge(into: Record<string, unknown>, from: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(from)) into[key] = isRecord(value) && isRecord(into[key]) ? merge(into[key] as Record<string, unknown>, value) : structuredClone(value);
  return into;
}

interface Options {
  link?: Link;
  /** The link's action specifications as the worker cached them, and as they are now. */
  specs?: Specification[];
  freshSpecs?: Specification[];
  /** Whether the creator holds the read permission, or the check fails. */
  granted?: boolean | Error;
  /** What the database answers or throws. */
  answer?: QueryResult;
  description?: DatabaseDescription;
  fail?: Error;
  /** Runs while the database works: another run taking the action in the meantime. */
  during?: (stored: LinkAction) => void;
  sealMaxBytes?: number;
}

function setup(action: Partial<LinkAction> & { parameters?: Record<string, unknown> | null } = {}, options: Options = {}) {
  const client = createReplyKey();
  const slug = (Object.entries(SPEC_OF).find(([, id]) => id === (action.specification_id ?? "as-query"))?.[0] ?? "run-query") as keyof typeof SPEC_OF;
  const parameters = slug === "run-query" ? { sql: SQL, limit: 50, reply_key: client.replyKey } : { reply_key: client.replyKey };
  const stored: LinkAction = { id: "act-1", status: "pending", specification_id: "as-query", created_by: "user-7", parameters, results: {}, ...action };
  const reports: LinkActionReport[] = [];
  const asked: Array<{ user: string; permission: string; nrn: string }> = [];
  const lists: string[] = [];
  const { link = LINK, granted = true, specs = SPECS, freshSpecs = specs } = options;
  const platform = {
    getLinkAction: async () => structuredClone(stored),
    getLink: async () => link,
    listLinkActionSpecifications: async (_id: string, list?: { fresh?: boolean }) => {
      lists.push(list?.fresh ? "fresh" : "cached");
      return list?.fresh ? freshSpecs : specs;
    },
    isActionGranted: async (user: string, permission: string, nrn: string) => {
      asked.push({ user, permission, nrn });
      if (granted instanceof Error) throw granted;
      return granted;
    },
    updateLinkAction: async (_link: string, _action: string, report: LinkActionReport) => {
      reports.push(structuredClone(report));
      if (report.status) stored.status = report.status;
      stored.results = merge(stored.results ?? {}, report.results ?? {});
    },
  } as unknown as Platform;
  const ran: Array<{ sql?: string; limit?: number; mode?: TransactionMode; connection: DatabaseConnection }> = [];
  const database: Database = {
    async describe(connection) {
      ran.push({ connection });
      options.during?.(stored);
      if (options.fail) throw options.fail;
      return options.description ?? DESCRIPTION;
    },
    async query(connection, sql, limit, mode) {
      ran.push({ sql, limit, mode, connection });
      options.during?.(stored);
      if (options.fail) throw options.fail;
      return options.answer ?? ANSWER;
    },
  };
  const logged: string[] = [];
  const handler = createReadActionHandler({ platform, database, resolveConnection: async () => CONNECTION, log: (text) => void logged.push(text), ...(options.sealMaxBytes ? { sealMaxBytes: options.sealMaxBytes } : {}) });
  // The envelope names the action; its parameters are not what runs (service-api's are).
  const payload = { id: "act-1", action: "service:action:create", specification: { id: stored.specification_id, slug }, link: { id: "lnk-1" }, parameters: { sql: "select 'from the notification'", reply_key: "from-the-notification" } };
  const open = (): SealedPayload => openSealed(stored.results!.sealed as Sealed, client.privateKey, "act-1");
  /** Everything a viewer of the action or the worker's log reads in clear. */
  const clear = () => JSON.stringify({ results: { ...stored.results, sealed: undefined }, messages: reports.flatMap((report) => report.messages ?? []), logged });
  return { handler, payload, stored, reports, asked, lists, ran, logged, open, clear, client };
}

describe("read actions: matching", () => {
  test("by the specification's slug alone: describe-database and run-query, complete or not; nothing else", () => {
    expect(isReadActionPayload({ id: "a", specification: { slug: "run-query" }, link: { id: "l" } })).toBe(true);
    expect(isReadActionPayload({ id: "a", specification: { slug: "describe-database" }, link: { id: "l" } })).toBe(true);
    // Incomplete, it is still a read: the handler answers it ignored, it never goes to bash.
    expect(isReadActionPayload({ id: "a", specification: { slug: "run-query" } })).toBe(true);
    expect(isReadActionPayload({ specification: { slug: "run-query" }, link: { id: "l" } })).toBe(true);
    expect(isReadActionPayload({ id: "a", specification: { slug: "run-statement" }, link: { id: "l" } })).toBe(false);
    expect(isReadActionPayload({ id: "a", slug: "run-query", specification: { slug: "database-user" }, link: { id: "l" } })).toBe(false);
    expect(isReadActionPayload({ id: "a", slug: "run-query", specification: { slug: "sql_browser" }, action: "catalog:action:create" })).toBe(false);
  });

  test("each read asks for service:link:read", () => {
    expect(LINK_PERMISSION).toEqual({ "describe-database": "service:link:read", "run-query": "service:link:read" });
  });
});

describe("read actions: a run", () => {
  test("run-query: the statement and limit service-api has, READ ONLY, its answer sealed to the reply key", async () => {
    const { handler, payload, reports, stored, ran, asked, open } = setup();
    expect(await handler(payload)).toEqual({ action_id: "act-1", status: "success", message: "the query ran; the result is sealed to the requester" });
    expect(ran).toEqual([{ sql: SQL, limit: 50, mode: "read", connection: CONNECTION }]);
    expect(asked).toEqual([{ user: "user-7", permission: "service:link:read", nrn: NRN }]);
    expect(reports.map((report) => report.status)).toEqual(["in_progress", "success"]);
    expect(Object.keys(stored.results!).sort()).toEqual(["claim", "sealed"]);
    expect(stored.status).toBe("success");
    // Exactly what the database answered: the shape the explorer reads.
    expect(open()).toEqual({ ok: true, data: ANSWER });
  });

  test("the answer is sealed to the action's own parameters.reply_key: a reply_key on the notification is not read", async () => {
    const { handler, payload, open, stored } = setup();
    const other = createReplyKey();
    expect(await handler({ ...payload, reply_key: other.replyKey })).toMatchObject({ status: "success" });
    expect(open()).toEqual({ ok: true, data: ANSWER });
    expect(() => openSealed(stored.results!.sealed as Sealed, other.privateKey, "act-1")).toThrow();
  });

  test("describe-database: the description, sealed", async () => {
    const { handler, payload, ran, open } = setup({ specification_id: "as-describe" });
    expect(await handler({ ...payload, specification: { id: "as-describe", slug: "describe-database" } })).toMatchObject({ status: "success" });
    expect(ran).toHaveLength(1);
    expect(open()).toEqual({ ok: true, data: DESCRIPTION });
  });

  test("a limit the action does not name is 200", async () => {
    const { handler, payload, ran, stored } = setup();
    delete (stored.parameters as Record<string, unknown>).limit;
    await handler(payload);
    expect(ran[0]?.limit).toBe(200);
  });

  test("the claim is a random token, stored with in_progress before the database is touched", async () => {
    const { handler, payload, reports } = setup();
    await handler(payload);
    expect(reports[0]!.status).toBe("in_progress");
    expect(Object.keys(reports[0]!.results!)).toEqual(["claim"]);
    expect(reports[0]!.results!.claim).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe("read actions: a specification created or changed after its list was cached", () => {
  const sync = SPECS.map((spec) => ({ ...spec, annotations: { execution: "sync", persist_result: false } }));

  test("no longer sync, or not in the cached list: the list is read again, once, and the read runs", async () => {
    for (const [slug, id] of Object.entries(SPEC_OF)) {
      for (const specs of [sync, SPECS.filter((spec) => spec.id !== id)]) {
        const { handler, payload, lists, ran, stored } = setup({ specification_id: id }, { specs, freshSpecs: SPECS });
        expect(await handler({ ...payload, specification: { id, slug } })).toMatchObject({ status: "success" });
        expect([lists, ran.length, stored.status]).toEqual([["cached", "fresh"], 1, "success"]);
      }
    }
  });

  test("still sync, or in neither list: refused after the second read, and left as it is", async () => {
    for (const [specs, code] of [[sync, "ACTION_IS_SYNC"], [[], "NOT_A_READ_ACTION"]] as const) {
      const { handler, payload, lists, ran, reports } = setup({}, { specs: [...specs] });
      expect(await handler(payload)).toMatchObject({ status: "ignored", code });
      expect([lists, ran, reports]).toEqual([["cached", "fresh"], [], []]);
    }
  });

  test("a cached copy the read can use is not read again", async () => {
    const { handler, payload, lists } = setup();
    expect(await handler(payload)).toMatchObject({ status: "success" });
    expect(lists).toEqual(["cached"]);
  });
});

describe("read actions: left alone", () => {
  test("an action that is not pending (an approval holds it, or it ended) is ignored with no PATCH", async () => {
    for (const status of ["pending_create", "in_progress", "success", "failed", "cancelled"]) {
      const { handler, payload, reports, ran } = setup({ status });
      expect(await handler(payload)).toMatchObject({ status: "ignored", code: "ACTION_NOT_PENDING" });
      expect(reports).toEqual([]);
      expect(ran).toEqual([]);
    }
  });

  test("an action of another specification than the link's own read action of that slug is ignored", async () => {
    for (const specificationId of ["as-run", "as-elsewhere"]) {
      const { handler, payload, reports, ran } = setup({ specification_id: specificationId });
      expect(await handler(payload)).toMatchObject({ status: "ignored", code: "NOT_A_READ_ACTION" });
      expect(reports).toEqual([]);
      expect(ran).toEqual([]);
    }
  });

  test("a link that is not active (or updating) is ignored; updating runs", async () => {
    for (const status of ["creating", "deleting", "failed", undefined]) {
      const { handler, payload, reports, ran } = setup({}, { link: { ...LINK, status } });
      expect(await handler(payload)).toMatchObject({ status: "ignored", code: "LINK_NOT_READY" });
      expect(reports).toEqual([]);
      expect(ran).toEqual([]);
    }
    const { handler, payload } = setup({}, { link: { ...LINK, status: "updating" } });
    expect(await handler(payload)).toMatchObject({ status: "success" });
  });

  test("ignored now, it runs on a later notification once it is pending", async () => {
    const { handler, payload, stored, ran } = setup({ status: "pending_create" });
    expect(await handler(payload)).toMatchObject({ status: "ignored" });
    stored.status = "pending";
    expect(await handler(payload)).toMatchObject({ status: "success" });
    expect(ran).toHaveLength(1);
  });

  test("missing or malformed ids are ignored without a request", async () => {
    const { handler, payload, reports, asked } = setup();
    for (const incomplete of [{ ...payload, id: "../act" }, { ...payload, link: { id: "lnk 1" } }, { ...payload, id: undefined }, { ...payload, id: 7 }, { ...payload, link: undefined }, { ...payload, link: null }, { ...payload, link: {} }]) {
      expect(await handler(incomplete)).toMatchObject({ status: "ignored", code: "BAD_REQUEST" });
    }
    expect(reports).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe("read actions: refused before the claim, any run alike", () => {
  test("an action that names no creator fails with LINK_ACCESS_DENIED, the code only, nothing run", async () => {
    for (const createdBy of [null, undefined, ""]) {
      const { handler, payload, reports, ran, asked, stored } = setup({ created_by: createdBy });
      expect(await handler(payload)).toMatchObject({ status: "failed", code: "LINK_ACCESS_DENIED" });
      expect(reports).toEqual([{ status: "failed", results: { error: { code: "LINK_ACCESS_DENIED" } }, messages: [expect.objectContaining({ level: "error", message: "refused: LINK_ACCESS_DENIED" })] }]);
      expect(stored.results).toEqual({ error: { code: "LINK_ACCESS_DENIED" } });
      expect(ran).toEqual([]);
      expect(asked).toEqual([]);
    }
  });

  test("invalid parameters fail with BAD_REQUEST, the code only; the message never quotes them", async () => {
    const good = createReplyKey().replyKey;
    const zero = Buffer.alloc(32).toString("base64url");
    const cases: Array<Record<string, unknown> | null> = [
      null,
      { sql: SQL, limit: 50 },
      { sql: SQL, reply_key: "short" },
      { sql: SQL, reply_key: zero },
      { sql: "   ", reply_key: good },
      { sql: "x".repeat(20_001), reply_key: good },
      { sql: SQL, limit: 0, reply_key: good },
      { sql: SQL, limit: 1001, reply_key: good },
      { sql: SQL, limit: 2.5, reply_key: good },
      { sql: SQL, reply_key: good, kind: "write" },
    ];
    for (const parameters of cases) {
      const { handler, payload, reports, ran, stored, logged } = setup({ parameters });
      expect(await handler(payload)).toMatchObject({ status: "failed", code: "BAD_REQUEST" });
      expect(reports).toHaveLength(1);
      expect(stored.results).toEqual({ error: { code: "BAD_REQUEST" } });
      expect(ran).toEqual([]);
      expect(logged.join("\n")).not.toContain("needle-0001");
    }
    const describe = setup({ specification_id: "as-describe", parameters: { reply_key: good, sql: SQL } });
    expect(await describe.handler(describe.payload)).toMatchObject({ status: "failed", code: "BAD_REQUEST" });
  });
});

describe("read actions: refused or failed after the claim", () => {
  test("the creator without service:link:read: failed, the code in clear, the message only sealed", async () => {
    const { handler, payload, stored, ran, open, reports } = setup({}, { granted: false });
    expect(await handler(payload)).toMatchObject({ status: "failed", code: "LINK_ACCESS_DENIED" });
    expect(ran).toEqual([]);
    expect(stored.status).toBe("failed");
    expect(Object.keys(stored.results!).sort()).toEqual(["claim", "error", "sealed"]);
    expect(stored.results!.error).toEqual({ code: "LINK_ACCESS_DENIED" });
    expect(open()).toEqual({ ok: false, error: { status: 403, code: "LINK_ACCESS_DENIED", message: "user user-7 may not run-query on link lnk-1: it needs service:link:read on the link" } });
    // The worker's own words (who may not do what) are the requester's; the action keeps the code.
    expect(JSON.stringify({ results: { ...stored.results, sealed: undefined }, messages: reports.flatMap((report) => report.messages ?? []) })).not.toContain("may not");
  });

  test("a permission check that cannot be made fails the action, nothing run", async () => {
    const { handler, payload, stored, ran, open } = setup({}, { granted: new Error("authz is down") });
    expect(await handler(payload)).toMatchObject({ status: "failed", code: "PERMISSION_CHECK_FAILED" });
    expect(ran).toEqual([]);
    expect(stored.results!.error).toEqual({ code: "PERMISSION_CHECK_FAILED" });
    expect(open()).toMatchObject({ ok: false, error: { status: 502, code: "PERMISSION_CHECK_FAILED" } });
  });

  test("a statement that writes is refused with the codes the explorer offers run-statement for", async () => {
    const cases: Array<[string, string]> = [
      ["insert into tasks (title) values ('x')", "WRITE_STATEMENT"],
      ["delete from tasks", "DESTRUCTIVE_STATEMENT"],
      ["drop table tasks", "DESTRUCTIVE_STATEMENT"],
      // Not a write, but it ends the application's connections: never run as a read.
      ["select pg_terminate_backend(pid) from pg_stat_activity", "DESTRUCTIVE_STATEMENT"],
    ];
    for (const [sql, code] of cases) {
      const { handler, payload, stored, ran, open } = setup({}, {});
      stored.parameters = { sql, reply_key: (stored.parameters as { reply_key: string }).reply_key };
      expect(await handler(payload)).toMatchObject({ status: "failed", code });
      expect(ran).toEqual([]);
      expect(stored.results!.error).toEqual({ code });
      // Sealed, the error says how to run it.
      expect(open()).toMatchObject({ ok: false, error: { status: 409, code, message: expect.stringContaining(`run-statement action with kind "${code === "WRITE_STATEMENT" ? "write" : "destructive"}"`) } });
    }
  });

  test("a read the database refuses as a write is DESTRUCTIVE_STATEMENT", async () => {
    const { handler, payload, stored } = setup({}, { fail: new QueryError("cannot execute nextval() in a read-only transaction", 400, "READ_ONLY") });
    expect(await handler(payload)).toMatchObject({ status: "failed", code: "DESTRUCTIVE_STATEMENT" });
    expect(stored.results!.error).toEqual({ code: "DESTRUCTIVE_STATEMENT" });
  });

  test("a database error: its words, SQLSTATE and position sealed, the code alone in clear, the password scrubbed", async () => {
    const fail = new QueryError(`${DB_WORDS} (SQLSTATE 42P01) (position 27) as app:${PASSWORD}`, 400, "QUERY_FAILED", 27, "42P01");
    const { handler, payload, stored, open, clear, logged } = setup({}, { fail });
    expect(await handler(payload)).toMatchObject({ status: "failed", code: "QUERY_FAILED" });
    expect(stored.results!.error).toEqual({ code: "QUERY_FAILED" });
    const opened = open();
    expect(opened).toMatchObject({ ok: false, error: { status: 400, code: "QUERY_FAILED", sqlstate: "42P01", position: 27, message: expect.stringContaining(DB_WORDS) } });
    expect(JSON.stringify(opened)).not.toContain(PASSWORD);
    expect(clear()).not.toContain("private_notes");
    // The log names the code, the SQLSTATE and the position, never the database's words.
    expect(logged).toContain("[sql-browser] run-query act-1 failed: QUERY_FAILED (SQLSTATE 42P01) (position 27)");
  });

  test("an unexpected error is WORKER, its text sealed and scrubbed", async () => {
    const { handler, payload, stored, open, logged } = setup({}, { fail: new Error(`socket closed for app:${PASSWORD}`) });
    expect(await handler(payload)).toMatchObject({ status: "failed", code: "WORKER" });
    expect(stored.results!.error).toEqual({ code: "WORKER" });
    expect(open()).toEqual({ ok: false, error: { status: 500, code: "WORKER", message: "socket closed for app:[redacted]" } });
    expect(logged.join("\n")).not.toContain(PASSWORD);
  });
});

describe("read actions: the size cap", () => {
  test("run-query keeps the leading rows that fit, marked truncated", async () => {
    const rows = Array.from({ length: 40 }, (_, index) => [index, "v".repeat(100)]);
    const answer: QueryResult = { columns: [{ name: "id", type: "int4" }, { name: "v", type: "text" }], rows, row_count: 40, truncated: false, cut_cells: [[3, 1, 5000], [30, 1, 5000]], elapsed_ms: 1, command: "SELECT" };
    const { handler, payload, open } = setup({}, { answer, sealMaxBytes: 2_000 });
    expect(await handler(payload)).toMatchObject({ status: "success" });
    const opened = open() as { ok: true; data: QueryResult };
    expect(opened.data.truncated).toBe(true);
    expect(opened.data.rows.length).toBeGreaterThan(0);
    expect(opened.data.rows.length).toBeLessThan(40);
    expect(opened.data.row_count).toBe(opened.data.rows.length);
    expect(opened.data.cut_cells).toEqual([[3, 1, 5000]]);
    expect(Buffer.byteLength(JSON.stringify(opened))).toBeLessThanOrEqual(2_000);
  });

  test("an answer whose columns alone do not fit is RESULT_TOO_LARGE", async () => {
    const answer: QueryResult = { ...ANSWER, columns: Array.from({ length: 50 }, (_, index) => ({ name: `column_${index}`, type: "text" })) };
    const { handler, payload, stored, open } = setup({}, { answer, sealMaxBytes: 1_000 });
    expect(await handler(payload)).toMatchObject({ status: "failed", code: "RESULT_TOO_LARGE" });
    expect(stored.results!.error).toEqual({ code: "RESULT_TOO_LARGE" });
    expect(open()).toMatchObject({ ok: false, error: { status: 413, code: "RESULT_TOO_LARGE" } });
  });

  test("a description over the cap is RESULT_TOO_LARGE", async () => {
    const description: DatabaseDescription = { ...DESCRIPTION, schemas: [{ name: "public", tables: Array.from({ length: 30 }, (_, index) => ({ name: `table_${index}`, kind: "table" as const, columns: [] })) }] };
    const { handler, payload, stored } = setup({ specification_id: "as-describe" }, { description, sealMaxBytes: 500 });
    expect(await handler({ ...payload, specification: { id: "as-describe", slug: "describe-database" } })).toMatchObject({ status: "failed", code: "RESULT_TOO_LARGE" });
    expect(stored.results!.error).toEqual({ code: "RESULT_TOO_LARGE" });
  });

  test("fitRows: an answer that fits is untouched", () => {
    expect(fitRows(ANSWER, 10_000)).toBe(ANSWER);
    expect(fitRows({ ...ANSWER, columns: [{ name: "x".repeat(200), type: "text" }] }, 100)).toBeUndefined();
  });
});

describe("read actions: one run reports", () => {
  test("the final report is skipped when another run's claim replaced this one", async () => {
    const { handler, payload, reports, stored } = setup({}, { during: (action) => void (action.results = { ...action.results, claim: "another-run" }) });
    expect(await handler(payload)).toMatchObject({ status: "ignored", code: "CLAIM_LOST" });
    expect(reports.map((report) => report.status)).toEqual(["in_progress"]);
    expect(stored.results).toEqual({ claim: "another-run" });
  });

  test("the final report is skipped when the action left in_progress meanwhile", async () => {
    const { handler, payload, reports } = setup({}, { during: (action) => void (action.status = "cancelled") });
    expect(await handler(payload)).toMatchObject({ status: "ignored", code: "CLAIM_LOST" });
    expect(reports).toHaveLength(1);
  });

  test("two deliveries to one worker at once run it once", async () => {
    const { handler, payload, ran } = setup();
    const outcomes = await Promise.all([handler(payload), handler(payload)]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["ignored", "success"]);
    expect(outcomes.find((outcome) => outcome.status === "ignored")).toMatchObject({ code: "ALREADY_TAKEN" });
    expect(ran).toHaveLength(1);
  });

  test("a delivery after the run finds it ended and leaves it alone", async () => {
    const { handler, payload, ran, reports } = setup();
    await handler(payload);
    expect(await handler(payload)).toMatchObject({ status: "ignored", code: "ACTION_NOT_PENDING" });
    expect(ran).toHaveLength(1);
    expect(reports).toHaveLength(2);
  });

  test("a final report the API keeps refusing becomes REPORT_FAILED after four tries, so the requester is not left polling", async () => {
    const api = setup();
    let calls = 0;
    const platform = {
      getLinkAction: async () => structuredClone(api.stored),
      getLink: async () => LINK,
      listLinkActionSpecifications: async () => SPECS,
      isActionGranted: async () => true,
      updateLinkAction: async (_l: string, _a: string, report: LinkActionReport) => {
        calls += 1;
        if (report.status === "success") throw new PlatformError("PATCH /link/lnk-1/action/act-1 answered HTTP 413: too large", 502);
        api.reports.push(report);
        if (report.status) api.stored.status = report.status;
        api.stored.results = merge(api.stored.results ?? {}, report.results ?? {});
      },
    } as unknown as Platform;
    const database: Database = { describe: async () => DESCRIPTION, query: async () => ANSWER };
    const handler = createReadActionHandler({ platform, database, resolveConnection: async () => CONNECTION, log: () => {}, reportRetryMs: [0, 0, 0] });
    expect(await handler(api.payload)).toMatchObject({ status: "failed", code: "REPORT_FAILED" });
    // The claim, four tries of the result, then REPORT_FAILED.
    expect(calls).toBe(6);
    expect(api.stored).toMatchObject({ status: "failed", results: { error: { code: "REPORT_FAILED" } } });
  });
});

describe("read actions: the read-back before the report", () => {
  /** A service-api whose reads of the action answer HTTP 503 from the `from`-th one on (the first is the handler's own check), `times` times. */
  async function flakyReadBack(from: number, times: number) {
    const api = setup();
    let reads = 0;
    const platform = {
      getLinkAction: async () => {
        reads += 1;
        if (reads >= from && reads < from + times) throw new PlatformError("GET /link/lnk-1/action/act-1 answered HTTP 503", 502);
        return structuredClone(api.stored);
      },
      getLink: async () => LINK,
      listLinkActionSpecifications: async () => SPECS,
      isActionGranted: async () => true,
      updateLinkAction: async (_l: string, _a: string, report: LinkActionReport) => {
        api.reports.push(structuredClone(report));
        if (report.status) api.stored.status = report.status;
        api.stored.results = merge(api.stored.results ?? {}, report.results ?? {});
      },
    } as unknown as Platform;
    const database: Database = { describe: async () => DESCRIPTION, query: async () => ANSWER };
    const handler = createReadActionHandler({ platform, database, resolveConnection: async () => CONNECTION, log: () => {}, reportRetryMs: [0, 0, 0] });
    return { ...api, handler, reads: () => reads };
  }

  test("a read-back that keeps failing ends the action as REPORT_FAILED instead of leaving it in_progress", async () => {
    const api = await flakyReadBack(2, Infinity);
    expect(await api.handler(api.payload)).toMatchObject({ status: "failed", code: "REPORT_FAILED" });
    expect(api.reads()).toBe(5);
    expect(api.reports.map((report) => report.status)).toEqual(["in_progress", "failed"]);
    expect(api.stored).toMatchObject({ status: "failed", results: { error: { code: "REPORT_FAILED" } } });
  });

  test("a read-back that fails once is tried again, and the result is reported", async () => {
    const api = await flakyReadBack(2, 1);
    expect(await api.handler(api.payload)).toMatchObject({ status: "success" });
    expect(api.reads()).toBe(3);
    expect(api.reports.map((report) => report.status)).toEqual(["in_progress", "success"]);
    expect(api.open()).toMatchObject({ ok: true, data: ANSWER });
  });
});

describe("read actions: the final report's retries", () => {
  /** A service-api whose final PATCHes (the ones with the result) throw `error`, `times` times. */
  function flakyReport(times: number, error: Error) {
    const api = setup();
    let tries = 0;
    const platform = {
      getLinkAction: async () => structuredClone(api.stored),
      getLink: async () => LINK,
      listLinkActionSpecifications: async () => SPECS,
      isActionGranted: async () => true,
      updateLinkAction: async (_l: string, _a: string, report: LinkActionReport) => {
        if (report.status === "success" && tries++ < times) throw error;
        api.reports.push(structuredClone(report));
        if (report.status) api.stored.status = report.status;
        api.stored.results = merge(api.stored.results ?? {}, report.results ?? {});
      },
    } as unknown as Platform;
    const database: Database = { describe: async () => DESCRIPTION, query: async () => ANSWER };
    const handler = createReadActionHandler({ platform, database, resolveConnection: async () => CONNECTION, log: () => {}, reportRetryMs: [0, 0, 0] });
    return { ...api, handler, tries: () => tries };
  }

  test.each([
    ["HTTP 503", new PlatformError("PATCH /link/lnk-1/action/act-1 answered HTTP 503", 502)],
    ["no answer", new Error("socket hang up")],
  ])("a final report lost once (%s) is tried again, and the result is reported", async (_case, error) => {
    const api = flakyReport(1, error);
    expect(await api.handler(api.payload)).toMatchObject({ status: "success" });
    expect(api.tries()).toBe(2);
    expect(api.reports.map((report) => report.status)).toEqual(["in_progress", "success"]);
    expect(api.open()).toMatchObject({ ok: true, data: ANSWER });
  });

  test("a final report that never gets an answer is not overwritten, after four tries", async () => {
    const api = flakyReport(Infinity, new Error("socket hang up"));
    expect(await api.handler(api.payload)).toMatchObject({ status: "failed", code: "REPORT_FAILED" });
    expect(api.tries()).toBe(4);
    expect(api.reports.map((report) => report.status)).toEqual(["in_progress"]);
  });
});

describe("read actions: at most once", () => {
  test("a read that ran, set back to pending (its claim nulled or not): left alone with ACTION_ALREADY_RUN, as it is, run once", async () => {
    for (const rearm of [{}, { claim: null }]) {
      const { handler, payload, stored, reports, ran } = setup();
      expect(await handler(payload)).toMatchObject({ status: "success" });
      const rearmed = { ...structuredClone(stored), status: "pending", results: { ...structuredClone(stored.results), ...rearm } };
      Object.assign(stored, structuredClone(rearmed));
      const reported = reports.length;
      expect(await handler(payload)).toMatchObject({ status: "ignored", code: "ACTION_ALREADY_RUN" });
      expect(stored).toEqual(rearmed);
      expect(reports).toHaveLength(reported);
      expect(ran).toHaveLength(1);
    }
  });

  test("a read that ran, set back to pending with another reply key: nothing sealed to the new key", async () => {
    const { handler, payload, stored, open, ran } = setup({ specification_id: "as-describe" });
    const describePayload = { ...payload, specification: { id: "as-describe", slug: "describe-database" } };
    expect(await handler(describePayload)).toMatchObject({ status: "success" });
    const sealed = stored.results!.sealed;
    const other = createReplyKey();
    stored.status = "pending";
    stored.parameters = { reply_key: other.replyKey };
    expect(await handler(describePayload)).toMatchObject({ status: "ignored", code: "ACTION_ALREADY_RUN" });
    expect(stored.status).toBe("pending");
    expect(stored.results!.sealed).toEqual(sealed);
    expect(open()).toMatchObject({ ok: true });
    expect(ran).toHaveLength(1);
  });

  test("a refused read, set back to pending with valid parameters: left alone as it is, never run", async () => {
    const { handler, payload, stored, reports, ran, asked, client } = setup({ parameters: { sql: "   ", reply_key: createReplyKey().replyKey } });
    expect(await handler(payload)).toMatchObject({ status: "failed", code: "BAD_REQUEST" });
    const rearmed = { ...structuredClone(stored), status: "pending", parameters: { sql: SQL, limit: 50, reply_key: client.replyKey } };
    Object.assign(stored, structuredClone(rearmed));
    expect(await handler(payload)).toMatchObject({ status: "ignored", code: "ACTION_ALREADY_RUN" });
    expect(stored).toEqual(rearmed);
    expect(reports).toHaveLength(1);
    expect(ran).toEqual([]);
    expect(asked).toEqual([]);
  });
});

describe("read actions: nothing in clear", () => {
  test("no statement, row, schema or database text in the results, the messages, the log or the outcome", async () => {
    const outcomes: unknown[] = [];
    const distinctive = [SQL, "needle-0001", ROW_VALUE, "secret_column", "private_notes", DB_WORDS, PASSWORD];
    const runs = [
      setup(),
      setup({ specification_id: "as-describe" }),
      setup({}, { granted: false }),
      setup({}, { fail: new QueryError(`${DB_WORDS} (SQLSTATE 42P01) (position 8)`, 400, "QUERY_FAILED", 8, "42P01") }),
      setup({}, { fail: new QueryError(`could not connect to db:5432/shop as app: password ${PASSWORD} rejected`, 400, "DATABASE_UNREACHABLE") }),
      setup({}, { answer: ANSWER, sealMaxBytes: 60 }),
    ];
    for (const run of runs) {
      const slug = run.stored.specification_id === "as-describe" ? "describe-database" : "run-query";
      outcomes.push(await run.handler({ ...run.payload, specification: { id: run.stored.specification_id, slug } }));
      const seen = `${run.clear()}${JSON.stringify(outcomes.at(-1))}`;
      for (const value of distinctive) expect(seen).not.toContain(value);
    }
  });
});
