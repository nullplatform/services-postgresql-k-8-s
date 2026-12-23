/**
 * The query explorer's reads as SYNCHRONOUS link actions: `describe-database` and `run-query` declare
 * `"annotations": { "execution": "sync", "persist_result": false, "timeout_ms": 20000 }`
 * (postgres-db/specs/links/database-user/actions). The plugin creates one with its parameters;
 * service-api notifies nobody when it reaches `pending` (after any approval). Its creator then calls
 * `POST /link/{id}/action/{id}/execute` with `{ execution_input: { reply_key } }`, a public key made
 * for that one call, from any tab and at any later time: service-api moves the action from `pending`
 * to `in_progress` (one caller wins), in the same step stores `results: { execution_input }`, and
 * delivers the execution here synchronously, with identifiers only:
 *
 *   `{ action: "service:action:execute", id, type, entity_nrn, created_by, requested_by,
 *      specification: { id, slug }, link: { id, entity_nrn, specification: { id, slug } }, service: { ... } }`
 *
 * The answer is one JSON object on stdout. service-api hands it back to the caller in the same call
 * as the finished action's results, and keeps none of it but a failure's code. This worker never
 * PATCHes the action.
 *
 *   `{ "sealed": {v,epk,iv,ct} }`  or  `{ "error": { "code": "QUERY_FAILED" }, "sealed"?: {...} }`
 *
 * A top-level `error` is what makes it a failure. `code` is always `^[A-Z][A-Z0-9_]{0,63}$`; the rows,
 * the schema and the database's words are only inside `sealed`. WORKER_BUSY, and no other code, comes
 * with `not_run: true`: the read got no turn on the database, so nothing ran, and service-api moves
 * the action back to `pending`, for its creator to execute again with a new key.
 *
 * The delivery only says WHICH action to answer and who asked; the parameters and the reply key are
 * the action's own. Per delivery, failing closed:
 *
 *   1. the action id is taken in this process before the first await.
 *   2. verify, from service-api (`GET /link/{id}/action/{id}`, never cached): the action is this
 *      link's and `in_progress`; it was created by the user the delivery names as `requested_by`; its
 *      specification is one of the link specification's reads, the slug the delivery names, and a
 *      sync one whose result is not persisted; it moved to `in_progress` no longer ago than the
 *      specification's `timeout_ms` plus CLOCK_SKEW_MS, so an action left `in_progress` is never
 *      answered later; the link is active (or updating); the parameters follow the read's rules
 *      (protocol.ts) and `results.execution_input.reply_key` is a usable key.
 *   3. `/authz`: the creator holds `service:link:read` at the link's NRN.
 *   4. the database, exactly as a durable read (readAction.ts): run-query classified and run READ
 *      ONLY; describe-database lists the user schemas. service-api waits `timeout_ms` for the answer
 *      and then ends the action `failed`, so the database step gets only what is left of it, less
 *      ANSWER_MARGIN_MS for the answer to travel back (postgres.ts RequestOptions): nothing left
 *      before it is EXECUTION_EXPIRED; no turn on the database while it lasts is WORKER_BUSY, and
 *      neither runs anything; a read still running when it ends is stopped (QUERY_TIMEOUT).
 *   5. the answer sealed (seal.ts v1, bound to the action id) to the action's reply key. A refusal in
 *      step 2 answers its code alone.
 *
 * Nothing of the statement, the reply key, the rows or the database's words is logged.
 */
import type { ResolveConnection } from "./connection";
import { logText } from "./logText";
import type { Platform, Specification } from "./platform";
import { type Database, QueryError, type QueryResult } from "./postgres";
import { CommandError, type QueryParameters, READ_ACTIONS, isSyncReadSpecification, parseSyncReadParameters, syncTimeoutMs } from "./protocol";
import { ID, type Verified, checkPermission, describeError, fitRows, isReadSlug, record, runOnDatabase, scrub } from "./readAction";
import { SEALED_MAX_BYTES, type Sealed, type SealedPayload, checkReplyKey, seal } from "./seal";

/** The action service-api delivers a synchronous action's execution under. */
export const EXECUTE_ACTION = "service:action:execute";

/** The form of every `error.code` this worker answers. */
export const WIRE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** How far this worker's clock and service-api's may drift apart when the action's age is checked. */
export const CLOCK_SKEW_MS = 5_000;

/**
 * Kept out of the database step's time for the answer to travel back (stdout, the agent,
 * notifications-api) before service-api's `timeout_ms` is up.
 */
export const ANSWER_MARGIN_MS = 2_000;

/** Whether a payload is a synchronous execution: by its action alone, so that none ever reaches a durable route. */
export function isSyncPayload(payload: Record<string, unknown>): boolean {
  return payload.action === EXECUTE_ACTION;
}

/**
 * What the worker answers an execution with, on stdout: the only place the answer ever is. `error`
 * makes it a failure; `not_run`, one that certainly ran nothing, so the action can be executed again.
 */
export type SyncAnswer = { sealed: Sealed; error?: undefined } | { error: { code: string; not_run?: true }; sealed?: Sealed };

export type SyncActionHandler = (payload: Record<string, unknown>) => Promise<SyncAnswer>;

export interface SyncActionOptions {
  platform: Platform;
  database: Database;
  resolveConnection: ResolveConnection;
  /** The worker's log (stderr): ids, slugs and codes only. */
  log?: (text: string) => void;
  /** The most bytes of plaintext one sealed answer holds (SEALED_MAX_BYTES); the tests lower it. */
  sealMaxBytes?: number;
  /** The clock the action's age is checked with; the tests set it. */
  now?: () => number;
}

/** What the delivery says: which action, and who asked. */
interface Delivery {
  actionId: string;
  linkId: string;
  slug: string;
  requestedBy: string;
}

/** The action as verified: what the read runs with. */
interface SyncVerified extends Pick<Verified, "link" | "slug" | "createdBy"> {
  parameters: QueryParameters;
  /** The key the answer is sealed to: the action's `results.execution_input.reply_key`. */
  replyKey: string;
  /** When, on this worker's clock, the database step must have ended for its answer to reach service-api in time. */
  answerBy: number;
}

/** The delivery's identifiers, when every one is well formed. */
function deliveryOf(payload: Record<string, unknown>): Delivery | undefined {
  const actionId = payload.id;
  const linkId = record(payload.link)?.id;
  const slug = record(payload.specification)?.slug;
  const requestedBy = payload.requested_by;
  if (typeof actionId !== "string" || !ID.test(actionId) || typeof linkId !== "string" || !ID.test(linkId)) return undefined;
  if (typeof slug !== "string" || typeof requestedBy !== "string" || !requestedBy) return undefined;
  return { actionId, linkId, slug, requestedBy };
}

/** A code in the wire form; every code this worker raises already is one. */
const wireCode = (code: string): string => (WIRE_CODE.test(code) ? code : "WORKER");

/**
 * Whether the read certainly never ran: it got no turn on the database. postgres.ts raises WORKER_BUSY
 * only before the connection opens, a read takes a single turn, and what a database reports never
 * becomes a QueryError with that code.
 */
const neverRan = (error: unknown): boolean => error instanceof QueryError && error.code === "WORKER_BUSY";

export function createSyncActionHandler({ platform, database, resolveConnection, log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES, now = Date.now }: SyncActionOptions): SyncActionHandler {
  // In this process, an action id is taken before the first await: a second delivery of the same
  // action while the first runs is refused. Released with the answer: an action whose read never ran
  // is executed again.
  const running = new Set<string>();

  /** The action and the link as service-api has them; see (2) above. */
  async function verify({ actionId, linkId, slug: deliveredSlug, requestedBy }: Delivery, received: number): Promise<SyncVerified> {
    const action = await platform.getLinkAction(linkId, actionId);
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_READ_ACTION");
    if (action.status !== "in_progress") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not in_progress`, 409, "ACTION_NOT_IN_PROGRESS");
    const createdBy = action.created_by;
    if (typeof createdBy !== "string" || !createdBy || createdBy !== requestedBy) throw new CommandError(`action ${actionId} was not created by the user who asked to execute it`, 403, "NOT_ACTION_CREATOR");

    const link = await platform.getLink(linkId, { secrets: false });
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, as service-api stored it; the delivery's slug must name the same one.
    // From the cached list when it holds the specification as a sync read; read again otherwise, since a
    // specification created or made one after the list was cached is not in it yet.
    const find = (specifications: Specification[]) => specifications.find((spec) => spec.id === action.specification_id);
    const cached = find(await platform.listLinkActionSpecifications(link.specification_id));
    const specification = isSyncReadSpecification(cached) ? cached : find(await platform.listLinkActionSpecifications(link.specification_id, { fresh: true }));
    const slug = specification?.slug;
    if (!isReadSlug(slug) || slug !== deliveredSlug) throw new CommandError(`action ${actionId} is not one of the link's read actions (${READ_ACTIONS.join(", ")})`, 403, "NOT_A_READ_ACTION");
    if (!isSyncReadSpecification(specification)) throw new CommandError(`action ${actionId} is not a synchronous one whose result is not persisted`, 409, "ACTION_NOT_SYNC");
    const updatedAt = Date.parse(action.updated_at ?? "");
    const timeoutMs = syncTimeoutMs(specification);
    const age = now() - updatedAt;
    if (!Number.isFinite(updatedAt) || age > timeoutMs + CLOCK_SKEW_MS || age < -CLOCK_SKEW_MS) throw new CommandError(`action ${actionId} moved to in_progress outside the time its execution is answered in`, 409, "EXECUTION_EXPIRED");
    if (link.status !== "active" && link.status !== "updating") throw new CommandError(`link ${linkId} is not active (status ${link.status ?? "unknown"})`, 409, "LINK_NOT_READY");
    const parameters = parseSyncReadParameters(slug, action.parameters);
    // The key of the execute call, as service-api stored it when it moved the action to in_progress.
    const replyKey = record(record(action.results)?.execution_input)?.reply_key;
    if (typeof replyKey !== "string") throw new CommandError("execution_input.reply_key is required (the 43-character base64url public key the answer is sealed to)", 400);
    checkReplyKey(replyKey);
    // service-api's wait started when the action moved, a little before the delivery arrived; with
    // its clock ahead of this one, from the arrival: the later of the two would overstate the time left.
    const answerBy = Math.min(updatedAt, received) + timeoutMs - ANSWER_MARGIN_MS;
    return { link, slug, parameters, replyKey, createdBy, answerBy };
  }

  /** A failure: its code, and its details sealed once the action, and so its key, is verified. */
  function failure(error: unknown, actionId: string, replyKey?: string): SyncAnswer {
    const details: SealedPayload = { ok: false, error: describeError(error) };
    const clear = { code: wireCode(details.error.code), ...(neverRan(error) ? { not_run: true as const } : {}) };
    if (!replyKey) return { error: clear };
    try {
      return { error: clear, sealed: seal(replyKey, actionId, details, { maxBytes: sealMaxBytes }) };
    } catch {
      // The details do not fit (a very long message): the code alone still tells the requester.
      return { error: clear };
    }
  }

  async function run(delivery: Delivery): Promise<SyncAnswer> {
    const { actionId } = delivery;
    const received = now();
    let verified: SyncVerified;
    try {
      verified = await verify(delivery, received);
    } catch (error) {
      log(`[sql-browser] sync read action ${actionId} refused: ${logText(error, [])}`);
      return failure(error, actionId);
    }
    const { slug, replyKey } = verified;
    const secrets: string[] = [];
    try {
      await checkPermission(platform, delivery.linkId, verified);
      const connection = await resolveConnection(verified.link);
      // Known to the scrubber from here on, whatever fails next.
      secrets.push(connection.password);
      const timeLeftMs = verified.answerBy - now();
      if (timeLeftMs <= 0) throw new CommandError(`the time to answer action ${actionId} ran out before the database was asked`, 409, "EXECUTION_EXPIRED");
      let data = await runOnDatabase(database, verified, connection, { timeLeftMs });
      if (slug === "run-query") {
        const fitted = fitRows(data as QueryResult, sealMaxBytes);
        if (!fitted) throw new CommandError(`the answer's columns alone take more than the ${sealMaxBytes} bytes one answer may hold`, 413, "RESULT_TOO_LARGE");
        data = fitted;
      }
      const sealed = seal(replyKey, actionId, { ok: true, data }, { maxBytes: sealMaxBytes });
      log(`[sql-browser] sync ${slug} ${actionId} success`);
      return { sealed };
    } catch (error) {
      log(`[sql-browser] sync ${slug} ${actionId} failed: ${logText(error, secrets)}`);
      return failure(scrub(error, secrets), actionId, replyKey);
    }
  }

  return async (payload) => {
    const delivery = deliveryOf(payload);
    if (!delivery) {
      log("[sql-browser] an execution delivery with a malformed action id, link id, slug or requester was refused");
      return { error: { code: "BAD_REQUEST" } };
    }
    const { actionId } = delivery;
    if (running.has(actionId)) return failure(new CommandError(`action ${actionId} is already being executed by this worker`, 409, "ALREADY_TAKEN"), actionId);
    running.add(actionId);
    try {
      return await run(delivery);
    } finally {
      running.delete(actionId);
    }
  };
}
