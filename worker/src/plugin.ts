/**
 * The worker: one plugin, three routes, all link actions of the database's link.
 *
 *   ephemeral-read: every `service:action:execute` delivery, the synchronous execution of an
 *   ephemeral read (ephemeral.ts), answered on stdout in the same call, sealed to the reply key
 *   the execute call bound to the action; never a PATCH, and never another route, whatever its slug.
 *   read-action: `describe-database` and `run-query` (readAction.ts) when their specification is
 *   not ephemeral, its result sealed to the browser tab that asked for it.
 *   run-statement: the link's `run-statement` action (statement.ts), every write, run and reported
 *   on the action once service-api (and any approval configured for it) let it through.
 *
 * Any other payload is refused by the SDK (`UNKNOWN_ACTION`): this worker runs nothing else.
 */
import { definePlugin, type Plugin, type Route } from "@nullplatform/plugin";
import { type EphemeralReadHandler, isEphemeralPayload } from "./ephemeral";
import { type ReadActionHandler, isReadActionPayload } from "./readAction";
import { type StatementHandler, isStatementPayload } from "./statement";

export interface WorkerOptions {
  /** NP_PACKAGE_NAME (default `sql-browser`) and NP_PACKAGE_VERSION (default `0.0.0`). */
  package: { name: string; version: string };
  read: ReadActionHandler;
  statement: StatementHandler;
  ephemeral: EphemeralReadHandler;
}

export function ephemeralReadRoute(handler: EphemeralReadHandler): Route {
  return {
    name: "ephemeral-read",
    match: (payload) => isEphemeralPayload(payload),
    // The answer itself, sealed: service-api hands it back to the requester in the same call and stores none of it.
    handler: async (payload) => ({ stdout: JSON.stringify(await handler(payload)) }),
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

export function createWorker(options: WorkerOptions): Plugin {
  return definePlugin({ package: options.package, routes: [ephemeralReadRoute(options.ephemeral), readActionRoute(options.read), statementRoute(options.statement)] });
}
