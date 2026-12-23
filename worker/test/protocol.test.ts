import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS } from "../src/postgres";
import { CommandError, DEFAULT_LIMIT, LIMIT_MAX, READ_ACTIONS, SQL_MAX, SYNC_READ_PARAMETERS, SYNC_TIMEOUT_DEFAULT_MS, SYNC_TIMEOUT_MAX_MS, isSyncReadSpecification, isSyncSpecification, parseReadParameters, parseSyncReadParameters, syncTimeoutMs } from "../src/protocol";
import { createReplyKey, seal } from "../src/seal";

const REPLY_KEY = "e06Qm75__kTEZaIgA31gjuNYl9Me-XLwf3SJLLD3PxM";

const refusal = (work: () => unknown): CommandError => {
  try {
    work();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error("expected a CommandError");
};

describe("protocol: a read action's parameters", () => {
  test("describe-database takes a reply key and nothing else", () => {
    expect(parseReadParameters("describe-database", { reply_key: REPLY_KEY })).toEqual({ replyKey: REPLY_KEY });
    for (const parameters of [{ reply_key: REPLY_KEY, sql: "select 1" }, { reply_key: REPLY_KEY, link_id: "lnk-1" }, { reply_key: REPLY_KEY, schema: "public" }]) {
      expect(refusal(() => parseReadParameters("describe-database", parameters))).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    }
  });

  test("run-query takes the statement as written and a limit that defaults to 200", () => {
    const sql = "  SELECT *\n  FROM customers -- all of them\n";
    expect(parseReadParameters("run-query", { sql, reply_key: REPLY_KEY })).toEqual({ sql, limit: DEFAULT_LIMIT, replyKey: REPLY_KEY });
    expect(DEFAULT_LIMIT).toBe(200);
    expect(parseReadParameters("run-query", { sql, limit: null, reply_key: REPLY_KEY }).limit).toBe(200);
    expect(parseReadParameters("run-query", { sql, limit: 1, reply_key: REPLY_KEY }).limit).toBe(1);
    expect(parseReadParameters("run-query", { sql, limit: LIMIT_MAX, reply_key: REPLY_KEY }).limit).toBe(1000);
  });

  test("sql is required, not blank, and at most 20000 characters; the message never quotes it", () => {
    expect(SQL_MAX).toBe(20_000);
    expect(parseReadParameters("run-query", { sql: "x".repeat(SQL_MAX), reply_key: REPLY_KEY }).sql).toHaveLength(SQL_MAX);
    for (const sql of [undefined, null, "", "   ", "\n\t ", 5, ["select 1"], { text: "select 1" }, "x".repeat(SQL_MAX + 1)]) {
      expect(refusal(() => parseReadParameters("run-query", { sql, reply_key: REPLY_KEY }))).toMatchObject({ status: 400, code: "BAD_REQUEST", message: "sql is required (one statement, up to 20000 characters)" });
    }
  });

  test("limit is an integer between 1 and 1000", () => {
    for (const limit of [0, -1, 1001, 1.5, "10", true, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(refusal(() => parseReadParameters("run-query", { sql: "select 1", limit, reply_key: REPLY_KEY }))).toMatchObject({ status: 400, message: "limit must be an integer between 1 and 1000" });
    }
  });

  test("reply_key is required, 43 base64url characters; undeclared parameters are refused", () => {
    for (const replyKey of [undefined, "", 12, `${REPLY_KEY}=`, REPLY_KEY.slice(1), `${REPLY_KEY.slice(0, 42)}+`]) {
      expect(refusal(() => parseReadParameters("run-query", { sql: "select 1", reply_key: replyKey }))).toMatchObject({ status: 400, code: "BAD_REQUEST", message: expect.stringContaining("reply_key is required") });
    }
    expect(refusal(() => parseReadParameters("run-query", { sql: "select 1", reply_key: REPLY_KEY, database: "other", timeout_ms: 0 }))).toMatchObject({ status: 400, message: "unexpected parameter(s): database, timeout_ms" });
  });

  test("parameters that are not an object are refused", () => {
    for (const parameters of ["select 1", ["x"], 3]) expect(refusal(() => parseReadParameters("run-query", parameters))).toMatchObject({ status: 400, message: "the action's parameters must be an object" });
    expect(refusal(() => parseReadParameters("describe-database", null))).toMatchObject({ status: 400, message: expect.stringContaining("reply_key is required") });
  });
});

describe("protocol: a sync read action's parameters", () => {
  test("they hold no reply key: it comes with the execute call", () => {
    expect(parseSyncReadParameters("describe-database", {})).toEqual({});
    expect(parseSyncReadParameters("describe-database", null)).toEqual({});
    expect(parseSyncReadParameters("run-query", { sql: "select 1" })).toEqual({ sql: "select 1", limit: DEFAULT_LIMIT });
    expect(parseSyncReadParameters("run-query", { sql: "select 1", limit: 5 })).toEqual({ sql: "select 1", limit: 5 });
  });

  test("a reply key among them is refused like any field the specification does not declare", () => {
    expect(refusal(() => parseSyncReadParameters("describe-database", { reply_key: REPLY_KEY }))).toMatchObject({ status: 400, code: "BAD_REQUEST", message: "unexpected parameter(s): reply_key" });
    expect(refusal(() => parseSyncReadParameters("run-query", { sql: "select 1", reply_key: REPLY_KEY }))).toMatchObject({ status: 400, code: "BAD_REQUEST", message: "unexpected parameter(s): reply_key" });
  });

  test("the statement and the limit follow the same rules as a durable read's", () => {
    for (const parameters of [{}, { sql: "" }, { sql: "x".repeat(SQL_MAX + 1) }, { sql: "select 1", limit: 0 }, { sql: "select 1", limit: LIMIT_MAX + 1 }, "select 1"]) {
      expect(refusal(() => parseSyncReadParameters("run-query", parameters))).toMatchObject({ status: 400, code: "BAD_REQUEST" });
    }
  });
});

describe("the action specifications the service publishes", () => {
  const read = (slug: string) => JSON.parse(readFileSync(join(import.meta.dir, `../../postgres-db/specs/links/database-user/actions/${slug}.json.tpl`), "utf8"));
  const ajv = new Ajv({ strict: false });

  // With parallelize false, one write waiting for its approval would block every other write of the
  // link, since service-api counts a pending_create action as one in progress.
  test("run-statement runs in parallel too, so a write waiting for approval does not block the link's other writes", () => {
    expect(read("run-statement")).toMatchObject({ slug: "run-statement", type: "custom", retryable: false, parallelize: true });
  });

  test("each read is a sync custom action whose result is not persisted; it runs in parallel and is never retried, declaring exactly the worker's parameters", () => {
    for (const slug of READ_ACTIONS) {
      const spec = read(slug);
      expect(spec).toMatchObject({ slug, type: "custom", retryable: false, parallelize: true });
      expect(spec.parameters.schema.additionalProperties).toBe(false);
      expect(Object.keys(spec.parameters.schema.properties).sort()).toEqual([...SYNC_READ_PARAMETERS[slug]].sort());
      expect(spec.parameters.schema.uiSchema.elements.map((element: { scope: string }) => element.scope)).toEqual(SYNC_READ_PARAMETERS[slug].map((field) => `#/properties/${field}`));
      // The reply key comes with the execute call, not as a parameter.
      expect(spec.parameters.schema.properties.reply_key).toBeUndefined();
      expect(spec.parameters.schema.required).not.toContain("reply_key");
      expect(JSON.stringify(spec.parameters)).not.toContain("reply_key");
      expect(spec.annotations).toEqual({ execution: "sync", persist_result: false, timeout_ms: 20000 });
      expect(spec.execution).toBeUndefined();
      expect(isSyncReadSpecification(spec)).toBe(true);
    }
    // Writes stay durable: their outcome is kept on the action.
    expect(read("run-statement")).toMatchObject({ slug: "run-statement", type: "custom", retryable: false, annotations: {} });
    expect(isSyncSpecification(read("run-statement"))).toBe(false);
  });

  test("the service's own actions stay async", () => {
    for (const slug of ["run-ddl-query", "run-dml-query"]) {
      expect(isSyncSpecification(JSON.parse(readFileSync(join(import.meta.dir, `../../postgres-db/specs/actions/${slug}.json.tpl`), "utf8")))).toBe(false);
    }
  });

  test("the reads' results schema accepts a sealed answer, and nothing that was not sealed", () => {
    const sealed = seal(createReplyKey().replyKey, "act-1", { ok: true, data: { rows: [] } });
    const strict = new Ajv();
    for (const slug of READ_ACTIONS) {
      const valid = strict.compile(read(slug).results.schema);
      expect(valid({ sealed })).toBe(true);
      const { ct, ...withoutCt } = sealed;
      for (const answer of [{}, { rows: [["x"]] }, { sealed, rows: [["x"]] }, { sealed: { ...sealed, note: "x" } }, { sealed: withoutCt }, { sealed: { ...sealed, v: 2 } }, { sealed: { ...sealed, v: "1" } }, { sealed: { ...sealed, ct: `${ct} in clear` } }, { sealed: "x" }]) {
        expect([slug, JSON.stringify(answer), valid(answer)]).toEqual([slug, JSON.stringify(answer), false]);
      }
    }
  });

  test("the reads' timeout is under the most service-api accepts, and leaves room for the worker's own limits", () => {
    for (const slug of READ_ACTIONS) {
      const timeoutMs = read(slug).annotations.timeout_ms;
      expect(syncTimeoutMs(read(slug))).toBe(timeoutMs);
      expect(timeoutMs).toBeLessThan(SYNC_TIMEOUT_MAX_MS);
      expect(timeoutMs).toBeGreaterThan(DEFAULT_STATEMENT_TIMEOUT_MS + DEFAULT_CONNECT_TIMEOUT_MS);
    }
  });

  test("the run-query schema accepts what the worker accepts, and refuses what it refuses", () => {
    const valid = ajv.compile(read("run-query").parameters.schema);
    const cases: Array<Record<string, unknown>> = [
      { sql: "select 1" },
      { sql: "select 1", limit: 1000 },
      { sql: "x".repeat(SQL_MAX) },
      { sql: "" },
      { sql: "select 1", limit: 0 },
      { sql: "select 1", limit: 1001 },
      { sql: "select 1", limit: 1.5 },
      { limit: 5 },
      { sql: "select 1", reply_key: REPLY_KEY },
      { sql: "select 1", other: 1 },
    ];
    for (const parameters of cases) {
      let accepted = true;
      try {
        parseSyncReadParameters("run-query", parameters);
      } catch {
        accepted = false;
      }
      expect([JSON.stringify(parameters).slice(0, 60), valid(parameters)]).toEqual([JSON.stringify(parameters).slice(0, 60), accepted]);
    }
  });

  test("the describe-database schema accepts no parameters at all, as the worker does", () => {
    const valid = ajv.compile(read("describe-database").parameters.schema);
    for (const parameters of [{}, { reply_key: REPLY_KEY }, { schema: "public" }]) {
      let accepted = true;
      try {
        parseSyncReadParameters("describe-database", parameters);
      } catch {
        accepted = false;
      }
      expect([JSON.stringify(parameters), valid(parameters)]).toEqual([JSON.stringify(parameters), accepted]);
    }
  });

  test("the annotations: only execution sync counts, and a read only with persist_result false; a timeout above the most service-api accepts is that most, and none is service-api's default", () => {
    for (const annotations of [undefined, null, {}, { execution: "async" }, { execution: true }, { persist_result: false }, "sync", ["sync"]]) {
      expect([isSyncSpecification({ annotations }), isSyncReadSpecification({ annotations })]).toEqual([false, false]);
    }
    expect([isSyncSpecification(undefined), isSyncReadSpecification(undefined)]).toEqual([false, false]);
    for (const persist_result of [undefined, true, null, "false", 0]) {
      const specification = { annotations: { execution: "sync", persist_result } };
      expect([isSyncSpecification(specification), isSyncReadSpecification(specification)]).toEqual([true, false]);
    }
    expect(isSyncReadSpecification({ annotations: { execution: "sync", persist_result: false } })).toBe(true);
    expect([SYNC_TIMEOUT_DEFAULT_MS, SYNC_TIMEOUT_MAX_MS]).toEqual([15000, 22000]);
    expect(syncTimeoutMs({ annotations: { execution: "sync", timeout_ms: 20000 } })).toBe(20000);
    for (const timeout_ms of [22001, 60000]) expect(syncTimeoutMs({ annotations: { execution: "sync", timeout_ms } })).toBe(SYNC_TIMEOUT_MAX_MS);
    for (const timeout_ms of [undefined, 0, -1, 1.5, "20000"]) expect(syncTimeoutMs({ annotations: { execution: "sync", timeout_ms } })).toBe(SYNC_TIMEOUT_DEFAULT_MS);
  });
});
