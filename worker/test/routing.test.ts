import { describe, expect, test } from "bun:test";
import { type Logger, handle, noopTracing, recordingPlatform } from "@nullplatform/plugin";
import { type EntrypointRun, bridgeConfigOf } from "../src/bridge";
import { DEFAULT_PERMISSIONS } from "../src/permissions";
import { PlatformError } from "../src/platform";
import type { EphemeralAnswer, EphemeralReadHandler } from "../src/ephemeral";
import { NOT_CONFIGURED, QUERY_EXPLORER_ONLY, createWorker, leaveAlone, leaveEphemeralAlone } from "../src/plugin";
import { type ReadActionHandler, type ReadOutcome, createReadActionHandler } from "../src/readAction";
import { type StatementHandler, type StatementOutcome, createStatementHandler } from "../src/statement";

// Which route answers what, through the SDK's own transport (`handle`, what exec runs): the query
// explorer's three link actions are the worker's; on the service's pin everything else is bash's, with
// NP_ACTION_CONTEXT the document as delivered, and on the query explorer's pin everything else is left
// alone, bash never runs.

const ENV = { NP_SCOPE_ENTRYPOINT: "/app/pkg/postgres-db/entrypoint/entrypoint", NP_SERVICE_PATH: "/app/pkg/postgres-db", NP_API_KEY: "agent-key", HOME: "/home/app" };
const THREE = ["describe-database", "run-query", "run-statement"];

interface Setup {
  read?: ReadActionHandler;
  statement?: StatementHandler;
  ephemeral?: EphemeralReadHandler;
  queryExplorer?: boolean;
  exitCode?: number;
}

function setup({ read = async (payload): Promise<ReadOutcome> => ({ action_id: String(payload.id), status: "success", message: "stub" }), statement = async (payload): Promise<StatementOutcome> => ({ action_id: String(payload.id), status: "success", message: "stub" }), ephemeral = async (): Promise<EphemeralAnswer> => ({ ok: true, sealed: { v: 1, epk: "e", iv: "i", ct: "c" } }), queryExplorer = false, exitCode = 0 }: Setup = {}) {
  const reads: Array<Record<string, unknown>> = [];
  const statements: Array<Record<string, unknown>> = [];
  const executions: Array<Record<string, unknown>> = [];
  const spawned: Array<{ argv: string[]; env: Record<string, string | undefined> }> = [];
  const logged: string[] = [];
  const spawn = async (argv: string[], env: Record<string, string | undefined>): Promise<EntrypointRun> => {
    spawned.push({ argv, env });
    return { exitCode, stdout: exitCode === 0 ? '{"ok":true}\n' : "partial\n", stderr: exitCode === 0 ? "" : "boom\n" };
  };
  const worker = createWorker({
    package: { name: "postgres-db", version: "1.2.3" },
    sources: ["service", "telemetry"],
    commandTypes: ["scope", "service", "action"],
    read: async (payload) => (reads.push(payload), read(payload)),
    statement: async (payload) => (statements.push(payload), statement(payload)),
    ephemeral: async (payload) => (executions.push(payload), ephemeral(payload)),
    queryExplorer,
    bridge: { ...bridgeConfigOf(ENV), spawn, mirror: { stdout: () => {}, stderr: () => {} } },
  });
  const log: Logger = { debug: () => {}, info: (m) => void logged.push(`info ${m}`), warn: (m) => void logged.push(`warn ${m}`), error: (m) => void logged.push(`error ${m}`) };
  const answer = async (document: unknown) => {
    const { output, success } = await handle(worker, typeof document === "string" ? document : JSON.stringify(document), { log, fetch: recordingPlatform().fetch, tracing: noopTracing });
    return { success, output: JSON.parse(output) };
  };
  return { worker, answer, reads, statements, executions, spawned, logged };
}

/** A link action's notification, as the agent delivers it: `{ notification: <the action's context> }`. */
const linkAction = (slug: string, extra: Record<string, unknown> = {}) => ({
  notification: { id: "act-1", action: "service:action:create", slug, status: "pending", type: "custom", parameters: { reply_key: "k" }, specification: { id: "as-1", slug }, link: { id: "lnk-1", specification: { id: "ls-1", slug: "database-user" } }, service: { id: "svc-1" }, ...extra },
});

/** Commands that are not one of the three: the service's own and any other. */
const OTHERS: Array<[string, unknown]> = [
  ["a service action", { notification: { action: "service:action:create", slug: "create-database", type: "create", service: { id: "svc-1", specification: { slug: "postgres-db" } }, parameters: { size: "small" } } }],
  ["a link action", { notification: { action: "link:action:create", slug: "create-database-user", type: "create", service: { id: "svc-1" }, link: { id: "lnk-1", attributes: { access: "read" } } } }],
  ["a custom link action of the service's own", linkAction("run-ddl-query")],
  ["another custom link action", linkAction("delete-object")],
  ["an action whose own slug, not its specification's, is the query explorer's", { notification: { id: "act-1", action: "service:action:create", slug: "run-query", specification: { slug: "database-user" }, link: { id: "lnk-1" } } }],
  // A catalog action is not a link action: bash gets it, as any unknown command.
  ["a catalog action", { notification: { id: "exec-1", action: "catalog:action:create", slug: "run-query", input: { link_id: "lnk-1" }, specification: { slug: "sql_browser" } } }],
  ["a bare command", { action: "run-query", link_id: "lnk-1", sql: "select 1" }],
  ["an unknown command", { notification: { action: "telemetry:metric:list", whatever: [1, 2.5, "x", null] } }],
];

describe("routing: the query explorer's link actions", () => {
  test("describe-database and run-query go to the read route: its summary on stdout; bash never runs", async () => {
    const { answer, reads, statements, spawned } = setup();
    for (const slug of ["describe-database", "run-query"]) {
      const { success, output } = await answer(linkAction(slug));
      expect(success).toBe(true);
      expect(output).toEqual({ success: true, data: { stdout: JSON.stringify({ action_id: "act-1", status: "success", message: "stub" }) } });
    }
    expect(reads.map((payload) => (payload.specification as { slug: string }).slug)).toEqual(["describe-database", "run-query"]);
    expect(statements).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test("run-statement goes to the statement route; bash never runs", async () => {
    const { answer, reads, statements, spawned } = setup();
    const { success } = await answer(linkAction("run-statement"));
    expect(success).toBe(true);
    expect(statements).toHaveLength(1);
    expect(reads).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test("every service:action:execute goes to the ephemeral route, whatever its slug: its answer is stdout; no durable route runs, bash never runs", async () => {
    const { answer, reads, statements, executions, spawned } = setup();
    for (const slug of ["describe-database", "run-query", "run-statement", "anything"]) {
      // The execute delivery carries identifiers and the execute call's reply key: no parameters, no status.
      const { success, output } = await answer(linkAction(slug, { action: "service:action:execute", status: undefined, parameters: undefined, created_by: "u-1", requested_by: "u-1", parameters_digest: "0".repeat(64), reply_key: "k" }));
      expect(success).toBe(true);
      expect(output).toEqual({ success: true, data: { stdout: JSON.stringify({ ok: true, sealed: { v: 1, epk: "e", iv: "i", ct: "c" } }) } });
    }
    expect(executions).toHaveLength(4);
    expect(reads).toEqual([]);
    expect(statements).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test("without a connection resolver (leaveEphemeralAlone) an execution is refused with the code alone, without a request; never bash's", async () => {
    const { answer, executions, spawned } = setup({ ephemeral: leaveEphemeralAlone });
    for (const slug of ["describe-database", "run-query", "anything"]) {
      const { success, output } = await answer(linkAction(slug, { action: "service:action:execute", status: undefined, parameters: undefined, reply_key: "k" }));
      expect(success).toBe(true);
      expect(JSON.parse(output.data.stdout)).toEqual({ ok: false, code: NOT_CONFIGURED });
    }
    expect(executions).toHaveLength(3);
    expect(spawned).toEqual([]);
  });

  test("without a connection resolver (leaveAlone) the three are left alone: ignored, never bash's", async () => {
    const { answer, spawned } = setup({ read: leaveAlone, statement: leaveAlone });
    for (const slug of THREE) {
      const { success, output } = await answer(linkAction(slug));
      expect(success).toBe(true);
      expect(JSON.parse(output.data.stdout)).toEqual({ action_id: "act-1", status: "ignored", code: NOT_CONFIGURED, message: expect.stringContaining("SQL_BROWSER_RESOLVER") });
    }
    expect(spawned).toEqual([]);
  });

  test("a handler that throws fails the command (the SDK's EXECUTION_ERROR) with its message; bash still never runs", async () => {
    const broken = setup({ read: async () => Promise.reject(new PlatformError("NP_API_KEY is not set on this worker; the agent injects it at spawn", 500, "NO_CREDENTIALS")) });
    const { success, output } = await broken.answer(linkAction("run-query"));
    expect(success).toBe(false);
    expect(output).toEqual({ success: false, error: "NP_API_KEY is not set on this worker; the agent injects it at spawn", errorCode: "EXECUTION_ERROR" });
    expect(broken.spawned).toEqual([]);
  });

  // Matched by `specification.slug` alone: without a valid action id or link, the route's own handler
  // answers ignored, on either pin; none of these ever reaches bash.
  const incomplete: Array<[string, (slug: string) => unknown]> = [
    ["without an action id", (slug) => linkAction(slug, { id: undefined })],
    ["with an action id that is not a string", (slug) => linkAction(slug, { id: 7 })],
    ["without a link", (slug) => linkAction(slug, { link: undefined })],
    ["with a null link", (slug) => linkAction(slug, { link: null })],
    ["with a link without an id", (slug) => linkAction(slug, { link: {} })],
  ];
  const nowhere = { platform: {} as never, database: {} as never, resolveConnection: async () => Promise.reject(new Error("never asked")), permissions: DEFAULT_PERMISSIONS };
  for (const [name, document] of incomplete) {
    test(`one of the three ${name}: ignored by its own route on both pins, never bash`, async () => {
      const explorer = setup({ queryExplorer: true, read: createReadActionHandler({ ...nowhere, log: () => {} }), statement: createStatementHandler({ ...nowhere, log: () => {} }) });
      const service = setup({ read: leaveAlone, statement: leaveAlone });
      for (const slug of THREE) {
        const answered = await explorer.answer(document(slug));
        expect(answered.success).toBe(true);
        expect(JSON.parse(answered.output.data.stdout)).toMatchObject({ status: "ignored", message: "the action or link id is missing or malformed" });
        const left = await service.answer(document(slug));
        expect(JSON.parse(left.output.data.stdout)).toMatchObject({ status: "ignored", code: NOT_CONFIGURED });
      }
      expect(explorer.reads).toHaveLength(2);
      expect(explorer.statements).toHaveLength(1);
      expect(explorer.spawned).toEqual([]);
      expect(service.spawned).toEqual([]);
    });
  }
});

describe("routing: the query explorer's pin runs no bash", () => {
  test("the three still go to their routes", async () => {
    const { answer, reads, statements, spawned } = setup({ queryExplorer: true });
    for (const slug of THREE) expect((await answer(linkAction(slug))).success).toBe(true);
    expect(reads).toHaveLength(2);
    expect(statements).toHaveLength(1);
    expect(spawned).toEqual([]);
  });

  for (const [name, document] of OTHERS) {
    test(`${name}: ignored (${QUERY_EXPLORER_ONLY}), bash never runs`, async () => {
      const { answer, spawned, reads, statements } = setup({ queryExplorer: true });
      const { success, output } = await answer(document);
      expect(success).toBe(true);
      const id = (document as { notification?: { id?: unknown } }).notification?.id;
      expect(JSON.parse(output.data.stdout)).toEqual({ action_id: typeof id === "string" ? id : "", status: "ignored", code: QUERY_EXPLORER_ONLY, message: expect.stringContaining("SQL_BROWSER_RESOLVER") });
      expect(reads).toEqual([]);
      expect(statements).toEqual([]);
      expect(spawned).toEqual([]);
    });
  }

  test("describe: the same routes by name, the third answered without bash", () => {
    const { worker } = setup({ queryExplorer: true });
    expect(worker.routes.map((route) => route.name)).toEqual(["ephemeral-read", "read-action", "run-statement", "execute"]);
  });
});


describe("routing: on the service's pin everything else runs bash as worker-bridge does", () => {

  for (const [name, document] of OTHERS) {
    test(`${name}: bash with the bridge's command line, environment and NP_ACTION_CONTEXT`, async () => {
      const { answer, spawned, reads, statements } = setup();
      const { success, output } = await answer(document);
      expect(success).toBe(true);
      expect(output).toEqual({ success: true, data: { exitCode: 0, stdout: '{"ok":true}\n', stderr: "" } });
      expect(reads).toEqual([]);
      expect(statements).toEqual([]);
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.argv).toEqual(["bash", ENV.NP_SCOPE_ENTRYPOINT, `--service-path=${ENV.NP_SERVICE_PATH}`]);
      expect(spawned[0]!.env).toEqual({ ...ENV, NP_ACTION_CONTEXT: JSON.stringify(document) });
    });
  }

  test("NP_ACTION_CONTEXT is the whole document: the notification wrapper and its siblings, not the unwrapped payload", async () => {
    const { answer, spawned } = setup();
    const document = { notification: { action: "service:action:create", id: 1 }, sibling: { kept: true } };
    await answer(document);
    expect(JSON.parse(spawned[0]!.env.NP_ACTION_CONTEXT!)).toEqual(document);
    // A document the shell left single-quoted (as the service channel's '${NOTIFICATION_CONTEXT}') arrives unquoted.
    await answer(`'${JSON.stringify(document)}'`);
    expect(JSON.parse(spawned[1]!.env.NP_ACTION_CONTEXT!)).toEqual(document);
  });

  test("a non-zero exit fails the command with the bridge's error text", async () => {
    const { answer, logged } = setup({ exitCode: 3 });
    const { success, output } = await answer({ notification: { action: "service:action:create" } });
    expect(success).toBe(false);
    expect(output).toEqual({ success: false, error: "boom\n", errorCode: "ENTRYPOINT_FAILED" });
    expect(logged.slice(0, 2)).toEqual(["info partial\n", "warn boom\n"]);
  });
});

describe("describe", () => {
  test("the package, its agent channel's selector and sources, and the bridge's command types", () => {
    const { worker } = setup();
    const manifest = worker.manifest();
    // worker-bridge's manifest is { name, version, command_types, agent: { selector, sources } }.
    expect(manifest).toMatchObject({ name: "postgres-db", slug: "postgres-db", version: "1.2.3", command_types: ["scope", "service", "action"], agent: { selector: { package: "postgres-db" }, sources: ["service", "telemetry"] } });
    // As the bridge's, it registers no channel of its own: the service's tofu module manages it.
    expect(manifest.components).toEqual([]);
    expect(worker.routes.map((route) => route.name)).toEqual(["ephemeral-read", "read-action", "run-statement", "execute"]);
  });
});
