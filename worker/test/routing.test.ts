import { describe, expect, test } from "bun:test";
import { type Logger, handle, noopTracing, recordingPlatform } from "@nullplatform/plugin";
import { PlatformError } from "../src/platform";
import { createWorker } from "../src/plugin";
import type { EphemeralAnswer } from "../src/ephemeral";
import type { ReadOutcome } from "../src/readAction";
import type { StatementOutcome } from "../src/statement";

// Which payloads the worker answers, through the SDK's own transport (`handle`, what exec runs):
// the read actions and run-statement of a link, and nothing else.

function setup({ read = async (payload: Record<string, unknown>): Promise<ReadOutcome> => ({ action_id: String(payload.id), status: "success", message: "stub" }) } = {}) {
  const reads: Array<Record<string, unknown>> = [];
  const statements: Array<Record<string, unknown>> = [];
  const executions: Array<Record<string, unknown>> = [];
  const logged: string[] = [];
  const worker = createWorker({
    package: { name: "sql-browser", version: "1.2.3" },
    read: async (payload) => (reads.push(payload), read(payload)),
    statement: async (payload): Promise<StatementOutcome> => (statements.push(payload), { action_id: String(payload.id), status: "success", message: "stub" }),
    ephemeral: async (payload): Promise<EphemeralAnswer> => (executions.push(payload), { ok: true, sealed: { v: 1, epk: "e", iv: "i", ct: "c" } }),
  });
  const log: Logger = { debug: () => {}, info: (m) => void logged.push(`info ${m}`), warn: (m) => void logged.push(`warn ${m}`), error: (m) => void logged.push(`error ${m}`) };
  const answer = async (document: unknown) => {
    const { output, success } = await handle(worker, JSON.stringify(document), { log, fetch: recordingPlatform().fetch, tracing: noopTracing });
    return { success, output: JSON.parse(output) };
  };
  return { worker, answer, reads, statements, executions, logged };
}

/** A link action's notification, as the agent delivers it: `{ notification: <the action's context> }`. */
const linkAction = (slug: string, extra: Record<string, unknown> = {}) => ({
  notification: { id: "act-1", action: "service:action:create", slug, status: "pending", type: "custom", parameters: { reply_key: "k" }, specification: { id: "as-1", slug }, link: { id: "lnk-1", specification: { id: "ls-1", slug: "database-user" } }, service: { id: "svc-1" }, ...extra },
});

describe("routing", () => {
  test("describe-database and run-query go to the read route: its summary on stdout", async () => {
    const { answer, reads, statements } = setup();
    for (const slug of ["describe-database", "run-query"]) {
      const { success, output } = await answer(linkAction(slug));
      expect(success).toBe(true);
      expect(output).toEqual({ success: true, data: { stdout: JSON.stringify({ action_id: "act-1", status: "success", message: "stub" }) } });
    }
    expect(reads.map((payload) => (payload.specification as { slug: string }).slug)).toEqual(["describe-database", "run-query"]);
    expect(statements).toEqual([]);
  });

  test("run-statement goes to the statement route", async () => {
    const { answer, reads, statements } = setup();
    const { success } = await answer(linkAction("run-statement"));
    expect(success).toBe(true);
    expect(statements).toHaveLength(1);
    expect(reads).toEqual([]);
  });

  test("every service:action:execute goes to the ephemeral route, whatever its slug: its answer is stdout; no durable route runs", async () => {
    const { answer, reads, statements, executions } = setup();
    for (const slug of ["describe-database", "run-query", "run-statement", "anything"]) {
      // The execute delivery carries identifiers and the execute call's reply key: no parameters, no status.
      const { success, output } = await answer(linkAction(slug, { action: "service:action:execute", status: undefined, parameters: undefined, created_by: "u-1", requested_by: "u-1", parameters_digest: "0".repeat(64), reply_key: "k" }));
      expect(success).toBe(true);
      expect(output).toEqual({ success: true, data: { stdout: JSON.stringify({ ok: true, sealed: { v: 1, epk: "e", iv: "i", ct: "c" } }) } });
    }
    expect(executions).toHaveLength(4);
    expect(reads).toEqual([]);
    expect(statements).toEqual([]);
  });

  test("anything else is nobody's: the SDK refuses it and no handler runs", async () => {
    const documents: unknown[] = [
      linkAction("delete-object"),
      linkAction("run-query", { id: undefined }),
      linkAction("run-query", { link: undefined }),
      { notification: { id: "exec-1", action: "catalog:action:create", slug: "run-query", input: { link_id: "lnk-1" }, specification: { slug: "sql_browser" } } },
      { notification: { action: "link:action:create", slug: "create-link", link: { id: "lnk-1" } } },
      { action: "run-query", link_id: "lnk-1", sql: "select 1" },
    ];
    for (const document of documents) {
      const { answer, reads, statements } = setup();
      const { success, output } = await answer(document);
      expect(success).toBe(false);
      expect(output).toMatchObject({ success: false, errorCode: "UNKNOWN_ACTION" });
      expect(reads).toEqual([]);
      expect(statements).toEqual([]);
    }
  });

  test("a handler that throws fails the command (the SDK's EXECUTION_ERROR) with its message", async () => {
    const broken = setup({ read: async () => Promise.reject(new PlatformError("NP_API_KEY is not set on this worker; the agent injects it at spawn", 500, "NO_CREDENTIALS")) });
    const { success, output } = await broken.answer(linkAction("run-query"));
    expect(success).toBe(false);
    expect(output).toEqual({ success: false, error: "NP_API_KEY is not set on this worker; the agent injects it at spawn", errorCode: "EXECUTION_ERROR" });
  });
});

describe("describe", () => {
  test("the package and its three routes; it registers nothing of its own", () => {
    const { worker } = setup();
    const manifest = worker.manifest();
    expect(manifest).toMatchObject({ name: "sql-browser", slug: "sql-browser", version: "1.2.3" });
    expect(manifest.components).toEqual([]);
    expect(worker.routes.map((route) => route.name)).toEqual(["ephemeral-read", "read-action", "run-statement"]);
  });
});
