import { describe, expect, test } from "bun:test";
import type { DatabaseConnection } from "../src/connection";
import type { Link, LinkAction, LinkActionReport, Platform, Specification } from "../src/platform";
import { type Database, QueryError, type QueryResult, type TransactionMode } from "../src/postgres";
import { createStatementHandler, isStatementPayload, STATEMENT_PERMISSIONS } from "../src/statement";

const LINK: Link = { id: "lnk-1", status: "active", specification_id: "ls-1", entity_nrn: "organization=1:account=2:namespace=3:application=4" };
const SPECS = [{ id: "as-delete", slug: "delete-object" }, { id: "as-run", slug: "run-statement" }];
const CONNECTION: DatabaseConnection = { host: "db", port: 5432, database: "shop", user: "app", password: "s3cret", ssl: false };
const PAYLOAD = { id: "act-1", action: "service:action:update", specification: { id: "as-run", slug: "run-statement" }, link: { id: "lnk-1" }, parameters: { sql: "select 'from the notification'", kind: "write" } };

interface Options {
  link?: Link;
  fail?: Error;
  answer?: Partial<QueryResult>;
  /** The link's action specifications as the worker cached them, and as they are now. */
  specs?: Specification[];
  freshSpecs?: Specification[];
  /** The permissions the action's creator holds; every one the worker asks for by default. */
  granted?: readonly string[] | Error;
}

/**
 * service-api as a fake that keeps one action: a PATCH merges results and replaces the status,
 * and every read returns what is stored then.
 */
function fakeServiceApi(action: Partial<LinkAction>, { link = LINK, granted = STATEMENT_PERMISSIONS, specs = SPECS, freshSpecs = specs }: Options = {}) {
  const stored: LinkAction = { id: "act-1", status: "pending", specification_id: "as-run", created_by: "user-7", results: {}, ...action };
  const reports: LinkActionReport[] = [];
  const asked: Array<{ user: string; permission: string; nrn: string }> = [];
  const lists: string[] = [];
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
      return granted.includes(permission);
    },
    updateLinkAction: async (_link: string, _action: string, report: LinkActionReport) => {
      reports.push(report);
      if (report.status) stored.status = report.status;
      stored.results = { ...stored.results, ...report.results };
    },
  } as unknown as Platform;
  return { platform, stored, reports, asked, lists };
}

function fakeDatabase({ fail, answer }: Options = {}) {
  const ran: Array<{ sql: string; mode?: TransactionMode }> = [];
  const database: Database = {
    describe: () => Promise.reject(new Error("not used")),
    async query(_connection, sql, _limit, mode) {
      ran.push({ sql, mode });
      if (fail) throw fail;
      return { columns: [], rows: [], row_count: 0, truncated: false, cut_cells: [], elapsed_ms: 3, command: sql.split(" ")[0]!.toUpperCase(), rows_affected: 2, ...answer } satisfies QueryResult;
    },
  };
  return { database, ran };
}

function setup(action: Partial<LinkAction> & { parameters?: Record<string, unknown> }, options: Options = {}) {
  const api = fakeServiceApi(action, options);
  const { database, ran } = fakeDatabase(options);
  const logged: string[] = [];
  const handler = createStatementHandler({ platform: api.platform, database, resolveConnection: async () => CONNECTION, log: (text) => void logged.push(text), claimSettleMs: 0, reportRetryMs: [0, 0, 0] });
  return { handler, payload: PAYLOAD, database, ran, logged, ...api };
}

describe("run-statement: a specification created or changed after its list was cached", () => {
  const action = { parameters: { sql: "insert into tasks values (1)", kind: "write" } };
  const sync = SPECS.map((spec) => ({ ...spec, annotations: { execution: "sync" } }));

  test("no longer sync, or not in the cached list: the list is read again, once, and the statement runs", async () => {
    for (const specs of [sync, SPECS.filter((spec) => spec.slug !== "run-statement")]) {
      const { handler, payload, lists, ran } = setup(action, { specs, freshSpecs: SPECS });
      expect(await handler(payload)).toMatchObject({ status: "success" });
      expect([lists, ran.length]).toEqual([["cached", "fresh"], 1]);
    }
  });

  test("still sync, or in neither list: refused after the second read, and left as it is", async () => {
    for (const [specs, code] of [[sync, "ACTION_IS_SYNC"], [[], "NOT_A_STATEMENT_ACTION"]] as const) {
      const { handler, payload, lists, ran, reports, logged } = setup(action, { specs: [...specs] });
      expect(await handler(payload)).toMatchObject({ status: "ignored" });
      expect([lists, ran, reports]).toEqual([["cached", "fresh"], [], []]);
      expect(logged.join()).toContain(code);
    }
  });

  test("a cached copy the statement can use is not read again", async () => {
    const { handler, payload, lists } = setup(action);
    expect(await handler(payload)).toMatchObject({ status: "success" });
    expect(lists).toEqual(["cached"]);
  });
});

describe("run-statement", () => {
  test("matches by the specification's slug alone: run-statement, complete or not; nothing else", () => {
    expect(isStatementPayload({ id: "a", specification: { slug: "run-statement" }, link: { id: "l" } })).toBe(true);
    // Incomplete, it is still a statement: the handler answers it ignored, it never goes to bash.
    expect(isStatementPayload({ specification: { slug: "run-statement" } })).toBe(true);
    expect(isStatementPayload({ id: "a", slug: "run-statement", specification: { slug: "database-user" }, link: { id: "l" } })).toBe(false);
    expect(isStatementPayload({ id: "a", specification: { slug: "delete-object" }, link: { id: "l" } })).toBe(false);
    expect(isStatementPayload({ id: "a", specification: { slug: "sql_browser" }, action: "catalog:action:create" })).toBe(false);
  });

  test("missing or malformed ids are ignored without a request", async () => {
    const { handler, payload, reports, asked, ran } = setup({ parameters: { sql: "delete from tasks where id = 1", kind: "destructive" } });
    for (const incomplete of [{ ...payload, id: "../act" }, { ...payload, link: { id: "lnk 1" } }, { ...payload, id: undefined }, { ...payload, id: 7 }, { ...payload, link: undefined }, { ...payload, link: null }, { ...payload, link: {} }]) {
      expect(await handler(incomplete)).toMatchObject({ status: "ignored", message: "the action or link id is missing or malformed" });
    }
    expect(reports).toEqual([]);
    expect(asked).toEqual([]);
    expect(ran).toEqual([]);
  });

  test("runs the statement service-api has, not the envelope's, committed, and reports on the action", async () => {
    const { handler, payload, reports, ran } = setup({ parameters: { sql: "delete from tasks where id = 1", kind: "destructive" } });
    expect(await handler(payload)).toMatchObject({ action_id: "act-1", status: "success" });
    expect(ran).toEqual([{ sql: "delete from tasks where id = 1", mode: "write" }]);
    expect(reports.map((report) => report.status)).toEqual(["in_progress", "success"]);
    expect(reports[1]!.results).toMatchObject({ command: "DELETE", rows_affected: 2 });
  });

  test("an insert declared as write runs; a delete declared as write fails without running", async () => {
    const insert = setup({ parameters: { sql: "insert into tasks (title) values ('a')", kind: "write" } });
    expect((await insert.handler(insert.payload)).status).toBe("success");
    const dodge = setup({ parameters: { sql: "delete from tasks", kind: "write" } });
    expect(await dodge.handler(dodge.payload)).toMatchObject({ status: "failed" });
    expect(dodge.ran).toEqual([]);
    expect(dodge.reports).toEqual([expect.objectContaining({ status: "failed", results: { error: expect.objectContaining({ code: "KIND_MISMATCH" }) } })]);
  });

  test("declaring more than the statement does is allowed", async () => {
    const { handler, payload, ran } = setup({ parameters: { sql: "insert into tasks (title) values ('a')", kind: "destructive" } });
    expect((await handler(payload)).status).toBe("success");
    expect(ran[0]!.mode).toBe("write");
  });

  test("a write that reads as a read runs as a write when declared destructive, and read-only when declared write", async () => {
    const sql = "with added as (insert into tasks (title) values ('a') returning id) select * from added";
    const destructive = setup({ parameters: { sql, kind: "destructive" } });
    expect((await destructive.handler(destructive.payload)).status).toBe("success");
    expect(destructive.ran).toEqual([{ sql, mode: "write" }]);
    const write = setup({ parameters: { sql, kind: "write" } });
    await write.handler(write.payload);
    expect(write.ran).toEqual([{ sql, mode: "read" }]);
  });

  test("leaves alone an action that is not pending, not run-statement, or on a link that is not ready", async () => {
    for (const [action, link] of [
      [{ status: "pending_create", parameters: { sql: "delete from t", kind: "destructive" } }, LINK],
      [{ specification_id: "as-delete", parameters: { sql: "delete from t", kind: "destructive" } }, LINK],
      [{ parameters: { sql: "delete from t", kind: "destructive" } }, { ...LINK, status: "deleting" }],
    ] as const) {
      const { handler, payload, reports, ran } = setup(action, { link });
      expect((await handler(payload)).status).toBe("ignored");
      expect(ran).toEqual([]);
      expect(reports).toEqual([]);
    }
  });

  test("an action left alone runs on a later notification, once it is pending", async () => {
    const { handler, payload, stored, ran } = setup({ status: "pending_create", parameters: { sql: "delete from t", kind: "destructive" } });
    expect((await handler(payload)).status).toBe("ignored");
    stored.status = "pending";
    expect((await handler(payload)).status).toBe("success");
    expect(ran).toHaveLength(1);
  });

  // Creating the action needs only service:action:create, so the worker asks for the link permissions itself.
  describe("the creator's permissions on the link", () => {
    test("are asked for the user service-api recorded, at the link's NRN, before anything runs", async () => {
      const { handler, payload, asked } = setup({ parameters: { sql: "insert into t values (1)", kind: "write" } });
      expect((await handler(payload)).status).toBe("success");
      expect(asked).toEqual(STATEMENT_PERMISSIONS.map((permission) => ({ user: "user-7", permission, nrn: LINK.entity_nrn! })));
      expect(STATEMENT_PERMISSIONS).toEqual(["service:link:read", "service:link:write"]);
    });

    test.each([
      ["without service:link:read, a statement that returns rows", "insert into t select * from customers returning *", "write", ["service:link:write"], "service:link:read"],
      ["without service:link:read, a SELECT sent as a write", "select id, email from customers", "write", ["service:link:write"], "service:link:read"],
      ["without service:link:write", "delete from t", "destructive", ["service:link:read"], "service:link:write"],
      ["with neither", "insert into t values (1)", "write", [], "service:link:read and service:link:write"],
    ])("refuses %s, and says so on the action", async (_name, sql, kind, granted, missing) => {
      const { handler, payload, reports, ran } = setup({ parameters: { sql, kind } }, { granted });
      expect(await handler(payload)).toMatchObject({ status: "failed" });
      expect(ran).toEqual([]);
      expect(reports.at(-1)).toEqual(expect.objectContaining({ status: "failed", results: { error: { code: "STATEMENT_ACCESS_DENIED", message: expect.stringContaining(`it needs ${missing} on the link`) } } }));
    });

    test("an action that names no creator is refused without asking", async () => {
      const { handler, payload, reports, ran, asked } = setup({ created_by: null, parameters: { sql: "insert into t values (1)", kind: "write" } });
      expect(await handler(payload)).toMatchObject({ status: "failed" });
      expect(ran).toEqual([]);
      expect(asked).toEqual([]);
      expect(reports).toEqual([expect.objectContaining({ status: "failed", results: { error: expect.objectContaining({ code: "STATEMENT_ACCESS_DENIED" }) } })]);
    });

    test("a check that cannot be made refuses", async () => {
      const { handler, payload, reports, ran } = setup({ parameters: { sql: "insert into t values (1)", kind: "write" } }, { granted: new Error("authz is down") });
      expect(await handler(payload)).toMatchObject({ status: "failed" });
      expect(ran).toEqual([]);
      expect(reports.at(-1)!.results).toEqual({ error: { code: "PERMISSION_CHECK_FAILED", message: expect.stringContaining("authz is down") } });
    });
  });

  // The claim on service-api, not the process, decides which delivery runs the action.
  describe("claiming the action", () => {
    test("two workers given the same pending action run it once", async () => {
      const api = fakeServiceApi({ parameters: { sql: "delete from t", kind: "destructive" } });
      const { database, ran } = fakeDatabase();
      const worker = () => createStatementHandler({ platform: api.platform, database, resolveConnection: async () => CONNECTION, log: () => {}, claimSettleMs: 0 });
      const outcomes = await Promise.all([worker()(PAYLOAD), worker()(PAYLOAD)]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["ignored", "success"]);
      expect(ran).toHaveLength(1);
      expect(api.stored.status).toBe("success");
    });

    test("two deliveries to one worker at once run it once", async () => {
      const { handler, payload, ran } = setup({ parameters: { sql: "delete from t", kind: "destructive" } });
      const outcomes = await Promise.all([handler(payload), handler(payload)]);
      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["ignored", "success"]);
      expect(ran).toHaveLength(1);
    });

    test("runs an action once per process", async () => {
      const { handler, payload, ran } = setup({ parameters: { sql: "delete from t", kind: "destructive" } });
      await handler(payload);
      expect((await handler(payload)).status).toBe("ignored");
      expect(ran).toHaveLength(1);
    });

    test("does not run an action whose claim another run holds", async () => {
      const { handler, payload, platform, stored, ran } = setup({ parameters: { sql: "delete from t", kind: "destructive" } });
      const update = platform.updateLinkAction;
      // Another run's claim lands right after this one's.
      platform.updateLinkAction = async (linkId, actionId, report) => {
        await update(linkId, actionId, report);
        if (report.status === "in_progress") stored.results = { ...stored.results, claim: "another-run" };
      };
      expect(await handler(payload)).toMatchObject({ status: "ignored", message: "action act-1 was taken by another run" });
      expect(ran).toEqual([]);
    });
  });

  describe("at most once", () => {
    /** A fresh worker on the same service-api: what a restart or another replica sees. */
    const restarted = (api: ReturnType<typeof setup>) => createStatementHandler({ platform: api.platform, database: api.database, resolveConnection: async () => CONNECTION, log: () => {}, claimSettleMs: 0, reportRetryMs: [0, 0, 0] });

    test("a statement that ran, set back to pending (its claim nulled or not): left alone with ACTION_ALREADY_RUN, as it is, committed once", async () => {
      for (const rearm of [{}, { claim: null }]) {
        const env = setup({ parameters: { sql: "delete from t", kind: "destructive" } });
        expect((await env.handler(env.payload)).status).toBe("success");
        const rearmed = { ...structuredClone(env.stored), status: "pending", results: { ...structuredClone(env.stored.results), ...rearm } };
        Object.assign(env.stored, structuredClone(rearmed));
        const reported = env.reports.length;
        const again = await restarted(env)(env.payload);
        expect(again).toMatchObject({ status: "ignored", message: expect.stringContaining("ACTION_ALREADY_RUN") });
        expect(env.stored).toEqual(rearmed);
        expect(env.reports).toHaveLength(reported);
        expect(env.ran).toHaveLength(1);
      }
    });

    test("a refused statement, set back to pending with a matching kind: left alone as it is, never run", async () => {
      const env = setup({ parameters: { sql: "delete from t", kind: "write" } });
      expect((await env.handler(env.payload)).status).toBe("failed");
      expect(env.stored.results).toMatchObject({ error: { code: "KIND_MISMATCH" } });
      const rearmed = { ...structuredClone(env.stored), status: "pending", parameters: { sql: "delete from t", kind: "destructive" } };
      Object.assign(env.stored, structuredClone(rearmed));
      expect(await restarted(env)(env.payload)).toMatchObject({ status: "ignored", message: expect.stringContaining("ACTION_ALREADY_RUN") });
      expect(env.stored).toEqual(rearmed);
      expect(env.reports).toHaveLength(1);
      expect(env.ran).toEqual([]);
      expect(env.asked).toEqual([]);
    });
  });

  // The action's results are readable by anyone who can read the link's actions.
  describe("what the action keeps", () => {
    test("what the statement did, never the rows it returned", async () => {
      const answer = { columns: [{ name: "email", type: "text" }], rows: [["ana@example.com"]], row_count: 1, command: "INSERT", rows_affected: 1 };
      const { handler, payload, reports } = setup({ parameters: { sql: "insert into t select * from customers returning email", kind: "write" } }, { answer });
      expect((await handler(payload)).status).toBe("success");
      expect(reports.at(-1)!.results).toEqual({ command: "INSERT", rows_affected: 1, row_count: 1, truncated: false, elapsed_ms: 3 });
    });

    test("a refusal keeps its SQLSTATE and position, not the database's words", async () => {
      const fail = new QueryError('invalid input syntax for type integer: "4111-1111" for s3cret (SQLSTATE 22P02) (position 31)', 400, "QUERY_FAILED", 31, "22P02");
      const { handler, payload, reports, logged } = setup({ parameters: { sql: "delete from t where id = '4111-1111'", kind: "destructive" } }, { fail });
      expect((await handler(payload)).status).toBe("failed");
      expect(reports.at(-1)).toMatchObject({
        status: "failed",
        results: { error: { code: "QUERY_FAILED", message: "the database refused the statement: a data exception (a value of the wrong type or out of range) (SQLSTATE 22P02) (position 31)" } },
      });
      expect(JSON.stringify(reports)).not.toContain("4111");
      // The worker's log says what failed, never the database's words, which can quote a value of the
      // statement (and the cluster's logs may be shipped elsewhere).
      expect(logged.join("\n")).toContain("run-statement act-1 failed: QUERY_FAILED (SQLSTATE 22P02) (position 31)");
      expect(logged.join("\n")).not.toContain("4111");
      expect(logged.join("\n")).not.toContain("s3cret");
    });

    test("a final report lost to a passing error is tried again, so the action does not stay in_progress", async () => {
      const { handler, payload, platform, reports, logged } = setup({ parameters: { sql: "insert into t values (1)", kind: "write" } });
      const update = platform.updateLinkAction;
      let failures = 2;
      platform.updateLinkAction = async (linkId, actionId, report) => {
        if (report.status === "success" && failures-- > 0) throw new Error("socket hang up");
        return update(linkId, actionId, report);
      };
      expect(await handler(payload)).toMatchObject({ status: "success" });
      expect(reports.at(-1)).toMatchObject({ status: "success" });
      expect(logged.at(-1)).toBe("[sql-browser] run-statement act-1 success");
    });

    test("a final report that keeps failing is logged and answered, after four tries", async () => {
      const { handler, payload, platform, stored, logged } = setup({ parameters: { sql: "insert into t values (1)", kind: "write" } });
      const update = platform.updateLinkAction;
      let finalTries = 0;
      platform.updateLinkAction = async (linkId, actionId, report) => {
        if (report.status === "success") {
          finalTries++;
          throw new Error("service-api answered 503");
        }
        return update(linkId, actionId, report);
      };
      expect(await handler(payload)).toEqual({ action_id: "act-1", status: "success", message: "the statement ran, but the action could not be updated" });
      expect(finalTries).toBe(4);
      expect(stored.status).toBe("in_progress");
      expect(logged.at(-1)).toBe("[sql-browser] run-statement act-1 success but not reported after 4 tries: WORKER: service-api answered 503");
    });

    test.each([
      [new QueryError("canceling statement due to statement timeout (statements may run for 10000 ms)", 408, "QUERY_TIMEOUT"), "QUERY_TIMEOUT", "the statement ran past its time limit (statements may run for 10000 ms)"],
      [new QueryError("could not connect to the database: getaddrinfo ENOTFOUND db.internal", 424, "DATABASE_UNREACHABLE"), "DATABASE_UNREACHABLE", "the database could not be reached, or the connection to it was lost"],
      [new QueryError('function raised "customer 42 is ana@example.com"', 400, "QUERY_FAILED", undefined, "P0001"), "QUERY_FAILED", "the database refused the statement: an error raised by a function (SQLSTATE P0001)"],
      [new QueryError("the query explorer does not run with a superuser role: use a link without admin access", 422, "ROLE_NOT_SUPPORTED"), "ROLE_NOT_SUPPORTED", "the query explorer does not run with a superuser role: use a link without admin access"],
      [new QueryError("the link's database role could not be checked: permission denied", 424, "ROLE_CHECK_FAILED"), "ROLE_CHECK_FAILED", "the link's database role could not be checked"],
      [
        new QueryError("a row of the answer takes more than 4194304 bytes as the database sends it: the statement was stopped and rolled back, nothing was applied", 413, "RESULT_TOO_LARGE"),
        "RESULT_TOO_LARGE",
        "a row of the answer takes more than 4194304 bytes as the database sends it: the statement was stopped and rolled back, nothing was applied",
      ],
      [
        new QueryError("the worker is running the most requests it runs at once (8) and none ended within 28000 ms: nothing ran, try again", 429, "WORKER_BUSY"),
        "WORKER_BUSY",
        "the worker is running the most requests it runs at once (8) and none ended within 28000 ms: nothing ran, try again",
      ],
      [new Error("socket hang up at 10.0.0.7"), "WORKER", "the worker failed while running the statement"],
    ])("keeps a message the worker wrote for %s", async (fail, code, text) => {
      const { handler, payload, reports } = setup({ parameters: { sql: "delete from t", kind: "destructive" } }, { fail });
      expect((await handler(payload)).status).toBe("failed");
      expect(reports.at(-1)!.results).toEqual({ error: { code, message: text } });
    });
  });
});
