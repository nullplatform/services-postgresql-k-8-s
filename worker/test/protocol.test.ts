import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv from "ajv";
import { CommandError, DEFAULT_LIMIT, EPHEMERAL_READ_ACTIONS, LIMIT_MAX, READ_ACTIONS, SQL_MAX, ephemeralReadParameters, parseReadParameters } from "../src/protocol";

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

describe("the action specifications the service publishes", () => {
  const read = (slug: string) => JSON.parse(readFileSync(join(import.meta.dir, `../../postgres-db/specs/links/database-user/actions/${slug}.json.tpl`), "utf8"));
  const ajv = new Ajv({ strict: false });

  // S12 (review 2026-12-02): with parallelize false, one write waiting for its approval blocked every
  // other write of the link, since service-api counts a pending_create action as one in progress.
  test("run-statement runs in parallel too, so a write waiting for approval does not block the link's other writes", () => {
    expect(read("run-statement")).toMatchObject({ slug: "run-statement", type: "custom", retryable: false, parallelize: true });
  });

  test("each read is an ephemeral custom action that runs in parallel and is never retried, declaring exactly the worker's parameters (no reply key)", () => {
    for (const slug of READ_ACTIONS) {
      const spec = read(slug);
      expect(spec).toMatchObject({ slug, type: "custom", retryable: false, parallelize: true });
      expect(spec.parameters.schema.additionalProperties).toBe(false);
      // The reply key comes with each execution, never in the parameters.
      expect(Object.keys(spec.parameters.schema.properties).sort()).toEqual([...ephemeralReadParameters(slug)].sort());
      expect(spec.parameters.schema.required).not.toContain("reply_key");
      expect(spec.parameters.schema.uiSchema.elements.map((element: { scope: string }) => element.scope)).toEqual(ephemeralReadParameters(slug).map((field) => `#/properties/${field}`));
      // service-api's limits for ephemeral: 1000..30000 ms, room for the 10 s statement timeout and the hops; nothing stored.
      expect(spec.execution).toEqual({ mode: "ephemeral", timeout_ms: 20000 });
      expect(spec.results).toEqual({ schema: {}, values: {} });
    }
    expect(EPHEMERAL_READ_ACTIONS).toEqual(READ_ACTIONS);
    // Writes stay durable: their outcome is kept on the action.
    expect(read("run-statement").execution).toBeUndefined();
    expect(read("run-statement")).toMatchObject({ slug: "run-statement", type: "custom", retryable: false });
  });

  test("the run-query schema accepts what the worker accepts from an execution, and refuses what it refuses", () => {
    const valid = ajv.compile(read("run-query").parameters.schema);
    const cases: Array<Record<string, unknown>> = [
      { sql: "select 1" },
      { sql: "select 1", limit: 1000 },
      { sql: "x".repeat(SQL_MAX) },
      { sql: "" },
      { sql: "select 1", limit: 0 },
      { sql: "select 1", limit: 1001 },
      { sql: "select 1", limit: 1.5 },
      { sql: "select 1", reply_key: REPLY_KEY },
      { limit: 10 },
      { sql: "select 1", other: 1 },
    ];
    for (const parameters of cases) {
      let accepted = true;
      try {
        parseReadParameters("run-query", parameters, { replyKey: REPLY_KEY });
      } catch {
        accepted = false;
      }
      expect([JSON.stringify(parameters).slice(0, 60), valid(parameters)]).toEqual([JSON.stringify(parameters).slice(0, 60), accepted]);
    }
  });

  test("describe-database takes no parameter at all; the reply key of an execution must be usable", () => {
    const valid = ajv.compile(read("describe-database").parameters.schema);
    expect(valid({})).toBe(true);
    expect(valid({ reply_key: REPLY_KEY })).toBe(false);
    expect(parseReadParameters("describe-database", {}, { replyKey: REPLY_KEY })).toEqual({ replyKey: REPLY_KEY });
    expect(() => parseReadParameters("describe-database", { reply_key: REPLY_KEY }, { replyKey: REPLY_KEY })).toThrow("unexpected parameter(s): reply_key");
    for (const replyKey of [undefined, "short", 7]) expect(() => parseReadParameters("describe-database", {}, { replyKey })).toThrow("reply_key is required");
  });
});
