/**
 * The image's worker: one plugin, three routes, tried in order.
 *
 *   1. read-action: `describe-database` and `run-query` (readAction.ts), every read of the query
 *      explorer, its result sealed to the browser tab that asked for it.
 *   2. run-statement: the link's `run-statement` action (statement.ts), every write, run and reported
 *      on the action once service-api (and any approval configured for it) let it through.
 *   3. execute: everything else (the postgres-db service's own service and link actions, and any
 *      command this worker does not know) runs the bash entrypoint, as worker-bridge does (bridge.ts).
 *
 * The first two match by `specification.slug`, an action id and a link, whether or not this worker
 * runs the query explorer: a worker without a connection resolver answers them with `leaveAlone`, so
 * none of the three ever reaches bash. Bash knows nothing of the query explorer.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { definePlugin, execute, type Plugin, type Route } from "@nullplatform/plugin";
import { type BridgeConfig, type Mirror, type Spawn, runEntrypoint } from "./bridge";
import { type ReadActionHandler, type ReadOutcome, isReadActionPayload } from "./readAction";
import { type StatementHandler, isStatementPayload } from "./statement";

export interface WorkerOptions {
  /** NP_PACKAGE_NAME (default `worker`) and NP_PACKAGE_VERSION (default `0.0.0`), as the bridge names itself. */
  package: { name: string; version: string };
  /** NP_AGENT_SOURCES: the notification sources the bridge's manifest declares for the package's channel. */
  sources: string[];
  /** NP_COMMAND_TYPES: the command types the bridge's manifest and Capabilities declare. */
  commandTypes: string[];
  read: ReadActionHandler;
  statement: StatementHandler;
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

/** The document a transport delivered, for the bash route: the SDK hands routes only the payload it unwraps from it. */
const delivered = new AsyncLocalStorage<Record<string, unknown>>();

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
    routes: [readActionRoute(options.read), statementRoute(options.statement), bridgeRoute(options.bridge)],
    // The bridge's manifest fields, which the SDK's describe has no place for (no route declares a
    // channel, and its Capabilities always answer `action`): printed beside it, as the bridge does.
    tooling: { command_types: options.commandTypes, agent },
  });
  // Every transport answers through `answer` with the parsed document: keep it for the bash route.
  return { ...plugin, answer: (document, ports) => delivered.run(document, () => plugin.answer(document, ports)) };
}
