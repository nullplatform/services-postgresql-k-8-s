/**
 * The worker: one plugin, two routes, both link actions of the database's link.
 *
 *   read-action: `describe-database` and `run-query` (readAction.ts), every read of the query
 *   explorer, its result sealed to the browser tab that asked for it.
 *   run-statement: the link's `run-statement` action (statement.ts), every write, run and reported
 *   on the action once service-api (and any approval configured for it) let it through.
 *
 * Any other payload is refused by the SDK (`UNKNOWN_ACTION`): this worker runs nothing else.
 */
import { definePlugin, type Plugin, type Route } from "@nullplatform/plugin";
import { type ReadActionHandler, isReadActionPayload } from "./readAction";
import { type StatementHandler, isStatementPayload } from "./statement";

export interface WorkerOptions {
  /** NP_PACKAGE_NAME (default `sql-browser`) and NP_PACKAGE_VERSION (default `0.0.0`). */
  package: { name: string; version: string };
  read: ReadActionHandler;
  statement: StatementHandler;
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

export function createWorker(options: WorkerOptions): Plugin {
  return definePlugin({ package: options.package, routes: [readActionRoute(options.read), statementRoute(options.statement)] });
}
