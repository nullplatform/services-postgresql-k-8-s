/**
 * The image's worker: one plugin, five routes, tried in order.
 *
 *   1. sync-action: every `service:action:execute` delivery, the synchronous execution of a read
 *      (syncAction.ts), answered on stdout in the same call, sealed to the reply key the execute call
 *      stored on the action, which its PATCHes only move; never another route, whatever its slug.
 *   2. health: any other notification of `describe-health`, answered `ignored` without a request: the health
 *      check is synchronous only, and its slug never reaches bash.
 *   3. read-action: `describe-database` and `run-query` (readAction.ts) when their specification is
 *      not sync, its result sealed to the browser tab that asked for it.
 *   4. run-statement: the link's `run-statement` action (statement.ts), every write, run and reported
 *      on the action once service-api (and any approval configured for it) let it through.
 *   5. execute: everything else (the postgres-db service's own service and link actions, and any
 *      command this worker does not know).
 *
 * The first matches by its action alone and the next three by `specification.slug` alone, whether or
 * not this worker runs the query explorer: a worker without a connection resolver answers them with
 * `leaveSyncAlone` and `leaveAlone`, and a notification without a valid action id or link is
 * answered `ignored` by the route's handler, so none of the four ever reaches bash. Each pin runs
 * only its own commands:
 *
 *   - the service's pin (no resolver) runs the bash entrypoint for the last route, as worker-bridge
 *     does (bridge.ts);
 *   - the query explorer's pin (a resolver) runs no bash at all: the last route answers `ignored`
 *     (`leaveToServiceRoute`), whatever its channel delivers.
 *
 * Bash knows nothing of the query explorer.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { definePlugin, execute, type Plugin, type Route } from "@nullplatform/plugin";
import { type BridgeConfig, type Mirror, type Spawn, runEntrypoint } from "./bridge";
import { HEALTH_ACTION } from "./protocol";
import { type ReadActionHandler, type ReadOutcome, isReadActionPayload, record } from "./readAction";
import { type StatementHandler, isStatementPayload } from "./statement";
import { type SyncAnswer, type SyncActionHandler, isSyncPayload } from "./syncAction";

export interface WorkerOptions {
  /** NP_PACKAGE_NAME (default `worker`) and NP_PACKAGE_VERSION (default `0.0.0`), as the bridge names itself. */
  package: { name: string; version: string };
  /** NP_AGENT_SOURCES: the notification sources the bridge's manifest declares for the package's channel. */
  sources: string[];
  /** NP_COMMAND_TYPES: the command types the bridge's manifest and Capabilities declare. */
  commandTypes: string[];
  read: ReadActionHandler;
  statement: StatementHandler;
  sync: SyncActionHandler;
  /**
   * Whether this worker runs the query explorer (it has a connection resolver). Such a worker runs
   * nothing else: every other command is answered `ignored` (QUERY_EXPLORER_ONLY), and bash never runs.
   */
  queryExplorer: boolean;
  bridge: BridgeConfig & { spawn?: Spawn; mirror?: Mirror };
}

/** The code a worker without a connection resolver answers the query explorer's actions with. */
export const NOT_CONFIGURED = "SQL_BROWSER_NOT_CONFIGURED";

/**
 * The handler of a worker that does not run the query explorer (no SQL_BROWSER_RESOLVER and no
 * SQL_BROWSER_DEV_DATABASE_URL): no request at all, the action stays as it is for the worker that does.
 */
export const leaveAlone = async (payload: Record<string, unknown>): Promise<ReadOutcome> => ({
  action_id: typeof payload.id === "string" ? payload.id : "",
  status: "ignored",
  code: NOT_CONFIGURED,
  message: "this worker does not run the query explorer's actions (no SQL_BROWSER_RESOLVER)",
});

/**
 * The sync route's handler on a worker that does not run the query explorer: no request at all.
 * An execution is answered in its own call, so the answer is the refusal's code alone.
 */
export const leaveSyncAlone = async (): Promise<SyncAnswer> => ({ error: { code: NOT_CONFIGURED } });

/** The code the query explorer's pin answers every other command with. */
export const QUERY_EXPLORER_ONLY = "SQL_BROWSER_ONLY";

/**
 * The last route of a worker that runs the query explorer: no request and no bash. The command
 * stays as it is for the service's pin, which runs it.
 */
export function leaveToServiceRoute(): Route {
  return execute(async (payload) => ({
    stdout: JSON.stringify({
      action_id: typeof payload.id === "string" ? payload.id : "",
      status: "ignored",
      code: QUERY_EXPLORER_ONLY,
      message: "this worker runs only the query explorer's actions (SQL_BROWSER_RESOLVER is set); the service's worker runs this command",
    }),
  }));
}

/** The document a transport delivered, for the bash route: the SDK hands routes only the payload it unwraps from it. */
const delivered = new AsyncLocalStorage<Record<string, unknown>>();

export function syncActionRoute(handler: SyncActionHandler): Route {
  return {
    name: "sync-action",
    match: (payload) => isSyncPayload(payload),
    // The answer itself. It travels as text on stdout, so a refusal's `error` is the answer's, never a
    // failed command: the agent delivers both the same way, and service-api reads which one it is.
    handler: async (payload, context) => ({ stdout: JSON.stringify(await handler(payload, { signal: context?.signal })) }),
  };
}

/**
 * A notification of `describe-health` that is not an execution: its specification is not a sync one, or a
 * channel delivers more than it should. Nothing runs, and the action stays as it is.
 */
export function healthRoute(): Route {
  return {
    name: "health",
    match: (payload) => record(payload.specification)?.slug === HEALTH_ACTION,
    handler: async (payload) => ({
      stdout: JSON.stringify({
        action_id: typeof payload.id === "string" ? payload.id : "",
        status: "ignored",
        code: "ACTION_IS_SYNC",
        message: `${HEALTH_ACTION} runs only through its execute call`,
      }),
    }),
  };
}

export function readActionRoute(handler: ReadActionHandler): Route {
  return {
    name: "read-action",
    match: (payload) => isReadActionPayload(payload),
    // The outcome is on the action itself, sealed; the agent only gets a summary without the statement or the rows.
    handler: async (payload) => ({ stdout: JSON.stringify(await handler(payload)) }),
  };
}

export function statementRoute(handler: StatementHandler): Route {
  return {
    name: "run-statement",
    match: (payload) => isStatementPayload(payload),
    // The outcome is on the action itself; the agent only gets a summary.
    handler: async (payload) => ({ stdout: JSON.stringify(await handler(payload)) }),
  };
}

export function bridgeRoute(bridge: WorkerOptions["bridge"]): Route {
  return execute(async (_payload, context) => {
    // NP_ACTION_CONTEXT is the whole document the agent delivered, `{ notification }` wrapper
    // and all, as the bridge passes it, not the payload the SDK unwrapped from it.
    const document = delivered.getStore();
    if (!document) throw new Error("the bash route runs only inside createWorker's plugin");
    return runEntrypoint(JSON.stringify(document), context, bridge, bridge.spawn, bridge.mirror);
  });
}

export function createWorker(options: WorkerOptions): Plugin {
  const agent = { selector: { package: options.package.name }, sources: options.sources };
  const plugin = definePlugin({
    package: options.package,
    agent,
    routes: [syncActionRoute(options.sync), healthRoute(), readActionRoute(options.read), statementRoute(options.statement), options.queryExplorer ? leaveToServiceRoute() : bridgeRoute(options.bridge)],
    // The bridge's manifest fields, which the SDK's describe has no place for (no route declares a
    // channel, and its Capabilities always answer `action`): printed beside it, as the bridge does.
    tooling: { command_types: options.commandTypes, agent },
  });
  // Every transport answers through `answer` with the parsed document: keep it for the bash route.
  return { ...plugin, answer: (document, ports) => delivered.run(document, () => plugin.answer(document, ports)) };
}
