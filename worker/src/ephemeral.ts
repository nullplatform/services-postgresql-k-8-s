/**
 * The query explorer's reads as EPHEMERAL link actions: `describe-database` and `run-query` declare
 * `execution: { mode: "ephemeral" }` (postgres-db/specs/links/database-user/actions), so creating one
 * only asks for the permission. service-api neither notifies on create nor on approval; the plugin
 * runs it with `POST /link/{id}/action/{id}/execute { reply_key }`, and service-api, after checking
 * the caller holds the permission, records a `running` execution and delivers it here synchronously
 * (notifications-api source `service_ephemeral`, never stored):
 *
 *   `{ id, action: "service:action:execute", specification: { id, slug }, link: { id, ... },
 *      parameters: { sql, limit }, created_by, execution: { id, executed_by, reply_key, timeout_ms }, ... }`
 *
 * The answer goes back on stdout in the same call, and nowhere else: never a PATCH of the action.
 *
 *   `{ "ok": true, "sealed": {v,epk,iv,ct} }`  or  `{ "ok": false, "code": "QUERY_FAILED", "sealed"?: {...} }`
 *
 * `code` is always `^[A-Z][A-Z0-9_]{0,63}$` (service-api records it on the execution); the rows, the
 * schema and the database's words are only inside `sealed`, sealed to the execution's reply key
 * (seal.ts v1, bound to the action id). The envelope is not trusted (anyone who can run an agent
 * command can forge one); per delivery, failing closed:
 *
 *   1. an execution id is taken in this process before the first await.
 *   2. verify, from service-api only: the execution is `running`, of this action, run by the user
 *      who created the action, and its `parameters_digest` is the digest of the parameters
 *      delivered (digest.ts), so the statement is the one service-api recorded; the action is this
 *      link's and `ephemeral`; its specification is the link specification's own read of that slug;
 *      the link is active (or updating); the parameters follow the read's rules (protocol.ts,
 *      without `reply_key`) and the execution's reply key is usable.
 *   3. `/authz`: the executor holds `service:link:read` at the link's NRN.
 *   4. the database, exactly as a durable read (readAction.ts): run-query classified and run READ
 *      ONLY; describe-database lists the user schemas.
 *
 * Nothing of the statement, the reply key, the rows or the database's words is logged.
 */
import type { ResolveConnection } from "./connection";
import { parametersDigest } from "./digest";
import { logText } from "./logText";
import type { Platform } from "./platform";
import type { Database, QueryResult } from "./postgres";
import { CommandError, READ_ACTIONS, REPLY_KEY, parseReadParameters } from "./protocol";
import { ID, type Verified, checkPermission, describeError, fitRows, isReadSlug, record, runOnDatabase, scrub } from "./readAction";
import { SEALED_MAX_BYTES, type Sealed, type SealedPayload, checkReplyKey, seal } from "./seal";

/** The action service-api delivers an ephemeral execution under. */
export const EXECUTE_ACTION = "service:action:execute";

/** The form service-api accepts for an execution's `error_code`: anything else it records as WORKER_FAILED. */
export const WIRE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Whether a payload is an ephemeral execution: by its action alone, so that none ever reaches a durable route. */
export function isEphemeralPayload(payload: Record<string, unknown>): boolean {
  return payload.action === EXECUTE_ACTION;
}

/** What the worker answers an execution with, on stdout: the only place the answer ever is. */
export interface EphemeralAnswer {
  ok: boolean;
  code?: string;
  sealed?: Sealed;
}

export type EphemeralReadHandler = (payload: Record<string, unknown>) => Promise<EphemeralAnswer>;

export interface EphemeralReadOptions {
  platform: Platform;
  database: Database;
  resolveConnection: ResolveConnection;
  /** The worker's log (stderr): ids, slugs and codes only. */
  log?: (text: string) => void;
  /** The most bytes of plaintext one sealed answer holds (SEALED_MAX_BYTES); the tests lower it. */
  sealMaxBytes?: number;
}

/** A code in the form service-api records; every code this worker raises already is one. */
const wireCode = (code: string): string => (WIRE_CODE.test(code) ? code : "WORKER");

/** An execution's reply key, when it is one a result can be sealed to. */
function usableReplyKey(value: unknown): string | undefined {
  if (typeof value !== "string" || !REPLY_KEY.test(value)) return undefined;
  try {
    checkReplyKey(value);
    return value;
  } catch {
    return undefined;
  }
}

export function createEphemeralReadHandler({ platform, database, resolveConnection, log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES }: EphemeralReadOptions): EphemeralReadHandler {
  // In this process, an execution id is taken before the first await: a second delivery of the same
  // execution while the first runs is refused. service-api runs one execution per action at a time.
  const running = new Set<string>();

  /** The execution, the action and the link as service-api has them; see (2) above. */
  async function verify(linkId: string, actionId: string, executionId: string, payload: Record<string, unknown>, execution: Record<string, unknown>): Promise<Verified> {
    const recorded = await platform.getLinkActionExecution(linkId, actionId, executionId);
    if (recorded.status !== "running") throw new CommandError(`execution ${executionId} is ${recorded.status ?? "unknown"}, not running`, 409, "EXECUTION_NOT_RUNNING");
    if (recorded.action_id !== undefined && String(recorded.action_id) !== actionId) throw new CommandError(`execution ${executionId} is not an execution of action ${actionId}`, 403, "EXECUTION_MISMATCH");
    const executedBy = recorded.executed_by;
    if (typeof executedBy !== "string" || !executedBy) throw new CommandError(`execution ${executionId} names no user who ran it`, 403, "LINK_ACCESS_DENIED");
    if (execution.executed_by !== undefined && execution.executed_by !== executedBy) throw new CommandError(`execution ${executionId} was not run by the user the delivery names`, 403, "EXECUTION_MISMATCH");
    // The statement comes from the delivery (service-api may hide it from this worker's reads): only the one it recorded runs.
    if (typeof recorded.parameters_digest !== "string" || recorded.parameters_digest !== parametersDigest(payload.parameters)) throw new CommandError(`the parameters delivered are not the ones execution ${executionId} was started with`, 403, "PARAMETERS_MISMATCH");

    const action = await platform.getLinkAction(linkId, actionId);
    // service-api reads an action by its id alone (ActionController.read): the link in the path only authorizes the read.
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_READ_ACTION");
    if (action.execution_mode !== "ephemeral") throw new CommandError(`action ${actionId} is not ephemeral`, 409, "ACTION_NOT_EPHEMERAL");
    if (action.created_by !== executedBy) throw new CommandError(`execution ${executionId} was not run by the user who created action ${actionId}`, 403, "NOT_ACTION_CREATOR");
    const link = await platform.getLink(linkId, { secrets: false });
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, never by a slug the delivery carries.
    const slug = (await platform.listLinkActionSpecifications(link.specification_id)).find((spec) => spec.id === action.specification_id)?.slug;
    if (!isReadSlug(slug)) throw new CommandError(`action ${actionId} is not one of the link's read actions (${READ_ACTIONS.join(", ")})`, 403, "NOT_A_READ_ACTION");
    if (link.status !== "active" && link.status !== "updating") throw new CommandError(`link ${linkId} is not active (status ${link.status ?? "unknown"})`, 409, "LINK_NOT_READY");
    const parameters = parseReadParameters(slug, payload.parameters, { replyKey: execution.reply_key });
    checkReplyKey(parameters.replyKey);
    return { link, slug, parameters, createdBy: executedBy };
  }

  /** A failure: its code in the form service-api records, and its details sealed when there is a key to seal them to. */
  function failure(error: unknown, actionId: string, replyKey: string | undefined): EphemeralAnswer {
    const payload: SealedPayload = { ok: false, error: describeError(error) };
    const code = wireCode(payload.error.code);
    if (!replyKey || !actionId) return { ok: false, code };
    try {
      return { ok: false, code, sealed: seal(replyKey, actionId, payload, { maxBytes: sealMaxBytes }) };
    } catch {
      // The details do not fit (a very long message): the code alone still tells the requester.
      return { ok: false, code };
    }
  }

  async function run(linkId: string, actionId: string, executionId: string, payload: Record<string, unknown>, execution: Record<string, unknown>, replyKey: string | undefined): Promise<EphemeralAnswer> {
    let verified: Verified;
    try {
      verified = await verify(linkId, actionId, executionId, payload, execution);
    } catch (error) {
      log(`[sql-browser] execution ${executionId} of read action ${actionId} refused: ${logText(error, [])}`);
      return failure(error, actionId, replyKey);
    }
    const { slug, parameters } = verified;
    const secrets: string[] = [];
    try {
      await checkPermission(platform, linkId, verified);
      const connection = await resolveConnection(verified.link);
      // Known to the scrubber from here on, whatever fails next.
      secrets.push(connection.password);
      let data = await runOnDatabase(database, verified, connection);
      if (slug === "run-query") {
        const fitted = fitRows(data as QueryResult, sealMaxBytes);
        if (!fitted) throw new CommandError(`the answer's columns alone take more than the ${sealMaxBytes} bytes one answer may hold`, 413, "RESULT_TOO_LARGE");
        data = fitted;
      }
      const sealed = seal(parameters.replyKey, actionId, { ok: true, data }, { maxBytes: sealMaxBytes });
      log(`[sql-browser] ${slug} execution ${executionId} of action ${actionId} success`);
      return { ok: true, sealed };
    } catch (error) {
      log(`[sql-browser] ${slug} execution ${executionId} of action ${actionId} failed: ${logText(error, secrets)}`);
      return failure(scrub(error, secrets), actionId, parameters.replyKey);
    }
  }

  return async (payload) => {
    const rawId = typeof payload.id === "string" ? payload.id : "";
    // Only a well-formed id is echoed to the log, or sealed to.
    const actionId = ID.test(rawId) ? rawId : "";
    const execution = record(payload.execution) ?? {};
    const executionId = typeof execution.id === "string" && ID.test(execution.id) ? execution.id : "";
    const replyKey = usableReplyKey(execution.reply_key);
    const linkValue = record(payload.link)?.id;
    const linkId = typeof linkValue === "string" && ID.test(linkValue) ? linkValue : "";
    if (!actionId || !linkId || !executionId) return failure(new CommandError("the delivery names no valid action, link or execution id", 400), actionId, replyKey);
    if (running.has(executionId)) return failure(new CommandError(`execution ${executionId} is already being run by this worker`, 409, "ALREADY_TAKEN"), actionId, replyKey);
    running.add(executionId);
    try {
      return await run(linkId, actionId, executionId, payload, execution, replyKey);
    } finally {
      running.delete(executionId);
    }
  };
}
