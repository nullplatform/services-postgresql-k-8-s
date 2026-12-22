/**
 * The query explorer's reads as EPHEMERAL link actions: `describe-database` and `run-query` declare
 * `"annotations": { "execution": "ephemeral", "timeout_ms": 20000 }`
 * (postgres-db/specs/links/database-user/actions). The plugin creates one with its parameters and
 * no reply key; service-api notifies nobody when it reaches `pending` (after any approval). Its
 * creator then calls `POST /link/{id}/action/{id}/execute` with `{ reply_key }`, a public key made
 * for that one call, from any tab and at any later time: service-api moves the action from `pending`
 * to `in_progress` (one caller wins), in the same step stores `results.reply_key_sha256`, the sha256
 * of that key (digest.ts), which binds the reply key to the action, and delivers the execution here
 * synchronously, with identifiers and the reply key, never the parameters:
 *
 *   `{ action: "service:action:execute", id, type, entity_nrn, created_by, requested_by, parameters_digest, reply_key,
 *      specification: { id, slug }, link: { id, entity_nrn, specification: { id, slug } }, service: { ... } }`
 *
 * The answer is one JSON object on stdout, handed back to the caller in the same call and stored
 * nowhere; service-api ends the action `success` or `failed` and writes nothing else to its results.
 * This worker never PATCHes the action.
 *
 *   `{ "ok": true, "sealed": {v,epk,iv,ct} }`  or  `{ "ok": false, "code": "QUERY_FAILED", "sealed"?: {...} }`
 *
 * `code` is always `^[A-Z][A-Z0-9_]{0,63}$`; the rows, the schema and the database's words are only
 * inside `sealed`. The delivery only says WHICH action to answer, what to compare it with, and the
 * key to seal to once the action binds it. Per delivery, failing closed:
 *
 *   1. the action id is taken in this process before the first await.
 *   2. verify, from service-api (`GET /link/{id}/action/{id}`, never cached): the action is this
 *      link's and `in_progress`; it was created by the user the delivery names as `requested_by`;
 *      the sha256 of its parameters' canonical JSON (digest.ts), as service-api returns them, is the
 *      delivery's `parameters_digest`; its `results.reply_key_sha256` is the sha256 of the delivery's
 *      `reply_key` (REPLY_KEY_MISMATCH otherwise); its specification is one of the link
 *      specification's reads, the slug the delivery names, and ephemeral; it moved to `in_progress`
 *      no longer ago than the specification's `timeout_ms` plus CLOCK_SKEW_MS, so an action left
 *      `in_progress` is never answered later; the link is active (or updating); the parameters
 *      follow the read's rules (protocol.ts) and the reply key is usable.
 *   3. `/authz`: the creator holds `service:link:read` at the link's NRN.
 *   4. the database, exactly as a durable read (readAction.ts): run-query classified and run READ
 *      ONLY; describe-database lists the user schemas. service-api waits `timeout_ms` for the answer
 *      and then ends the action `failed`, so the database step gets only what is left of it, less
 *      ANSWER_MARGIN_MS for the answer to travel back (postgres.ts RequestOptions): nothing left
 *      before it is EXECUTION_EXPIRED; no turn on the database while it lasts is WORKER_BUSY, and
 *      neither runs anything; a read still running when it ends is stopped (QUERY_TIMEOUT).
 *   5. the answer sealed (seal.ts v1, bound to the action id) to the delivery's `reply_key`, the one
 *      step 2 found bound to the action. The delivery cannot choose another key: a key the action
 *      does not bind is refused before anything runs. A refusal in step 2 answers its code alone.
 *
 * Nothing of the statement, the reply key, the rows or the database's words is logged.
 */
import type { ResolveConnection } from "./connection";
import { parametersDigest, replyKeyDigest } from "./digest";
import { logText } from "./logText";
import type { Platform, Specification } from "./platform";
import type { Database, QueryResult } from "./postgres";
import { CommandError, type QueryParameters, READ_ACTIONS, REPLY_KEY, ephemeralTimeoutMs, isEphemeral, parseEphemeralReadParameters } from "./protocol";
import { ID, type Verified, checkPermission, describeError, fitRows, isReadSlug, record, runOnDatabase, scrub } from "./readAction";
import { SEALED_MAX_BYTES, type Sealed, type SealedPayload, checkReplyKey, seal } from "./seal";

/** The action service-api delivers an ephemeral action's execution under. */
export const EXECUTE_ACTION = "service:action:execute";

/** The form service-api accepts for the answer's `code`. */
export const WIRE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** How far this worker's clock and service-api's may drift apart when the action's age is checked. */
export const CLOCK_SKEW_MS = 5_000;

/**
 * Kept out of the database step's time for the answer to travel back (stdout, the agent,
 * notifications-api) before service-api's `timeout_ms` is up.
 */
export const ANSWER_MARGIN_MS = 2_000;

const DIGEST = /^[0-9a-f]{64}$/;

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
  /** The clock the action's age is checked with; the tests set it. */
  now?: () => number;
}

/** What the delivery says: which action, who asked, the digest of the parameters they asked with, and the key to seal to. */
interface Delivery {
  actionId: string;
  linkId: string;
  slug: string;
  requestedBy: string;
  digest: string;
  /** Answered to only once the action binds it (`results.reply_key_sha256`). */
  replyKey: string;
}

/** The action as verified: what the read runs with. Its answer is sealed to the delivery's reply key. */
interface EphemeralVerified extends Pick<Verified, "link" | "slug" | "createdBy"> {
  parameters: QueryParameters;
  /** When, on this worker's clock, the database step must have ended for its answer to reach service-api in time. */
  answerBy: number;
}

/** The delivery's identifiers, when every one is well formed. */
function deliveryOf(payload: Record<string, unknown>): Delivery | undefined {
  const actionId = payload.id;
  const linkId = record(payload.link)?.id;
  const slug = record(payload.specification)?.slug;
  const requestedBy = payload.requested_by;
  const digest = payload.parameters_digest;
  const replyKey = payload.reply_key;
  if (typeof actionId !== "string" || !ID.test(actionId) || typeof linkId !== "string" || !ID.test(linkId)) return undefined;
  if (typeof slug !== "string" || typeof requestedBy !== "string" || !requestedBy || typeof digest !== "string" || !DIGEST.test(digest)) return undefined;
  if (typeof replyKey !== "string" || !REPLY_KEY.test(replyKey)) return undefined;
  return { actionId, linkId, slug, requestedBy, digest, replyKey };
}

/** A code in the form service-api accepts; every code this worker raises already is one. */
const wireCode = (code: string): string => (WIRE_CODE.test(code) ? code : "WORKER");

export function createEphemeralReadHandler({ platform, database, resolveConnection, log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES, now = Date.now }: EphemeralReadOptions): EphemeralReadHandler {
  // In this process, an action id is taken before the first await: a second delivery of the same
  // action while the first runs is refused. service-api executes an action once.
  const running = new Set<string>();

  /** The action and the link as service-api has them; see (2) above. */
  async function verify({ actionId, linkId, slug: deliveredSlug, requestedBy, digest, replyKey }: Delivery, received: number): Promise<EphemeralVerified> {
    const action = await platform.getLinkAction(linkId, actionId);
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_READ_ACTION");
    if (action.status !== "in_progress") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not in_progress`, 409, "ACTION_NOT_IN_PROGRESS");
    const createdBy = action.created_by;
    if (typeof createdBy !== "string" || !createdBy || createdBy !== requestedBy) throw new CommandError(`action ${actionId} was not created by the user who asked to execute it`, 403, "NOT_ACTION_CREATOR");
    // Over the parameters exactly as service-api returns them (an ephemeral read's hold no reply key).
    if (parametersDigest(action.parameters) !== digest) throw new CommandError(`the parameters of action ${actionId} are not the ones the execution was asked with`, 403, "PARAMETERS_MISMATCH");
    // The reply key service-api bound to the action when it moved it to in_progress: the delivery cannot choose another.
    const bound = record(action.results)?.reply_key_sha256;
    if (typeof bound !== "string" || !DIGEST.test(bound) || bound !== replyKeyDigest(replyKey)) throw new CommandError(`the reply key of the execution is not the one bound to action ${actionId}`, 403, "REPLY_KEY_MISMATCH");

    const link = await platform.getLink(linkId, { secrets: false });
    if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
    // By the specification's id, as service-api stored it; the delivery's slug must name the same one.
    // From the cached list when it holds the specification as ephemeral; read again otherwise, since a
    // specification created or made ephemeral after the list was cached is not in it yet.
    const find = (specifications: Specification[]) => specifications.find((spec) => spec.id === action.specification_id);
    const cached = find(await platform.listLinkActionSpecifications(link.specification_id));
    const specification = isEphemeral(cached) ? cached : find(await platform.listLinkActionSpecifications(link.specification_id, { fresh: true }));
    const slug = specification?.slug;
    if (!isReadSlug(slug) || slug !== deliveredSlug) throw new CommandError(`action ${actionId} is not one of the link's read actions (${READ_ACTIONS.join(", ")})`, 403, "NOT_A_READ_ACTION");
    if (!isEphemeral(specification)) throw new CommandError(`action ${actionId} is not ephemeral`, 409, "ACTION_NOT_EPHEMERAL");
    const updatedAt = Date.parse(action.updated_at ?? "");
    const timeoutMs = ephemeralTimeoutMs(specification);
    const age = now() - updatedAt;
    if (!Number.isFinite(updatedAt) || age > timeoutMs + CLOCK_SKEW_MS || age < -CLOCK_SKEW_MS) throw new CommandError(`action ${actionId} moved to in_progress outside the time its execution is answered in`, 409, "EXECUTION_EXPIRED");
    if (link.status !== "active" && link.status !== "updating") throw new CommandError(`link ${linkId} is not active (status ${link.status ?? "unknown"})`, 409, "LINK_NOT_READY");
    const parameters = parseEphemeralReadParameters(slug, action.parameters);
    checkReplyKey(replyKey);
    // service-api's wait started when the action moved, a little before the delivery arrived; with
    // its clock ahead of this one, from the arrival: the later of the two would overstate the time left.
    const answerBy = Math.min(updatedAt, received) + timeoutMs - ANSWER_MARGIN_MS;
    return { link, slug, parameters, createdBy, answerBy };
  }

  /** A failure: its code in the form service-api accepts, and its details sealed when the key is known to be bound to the action. */
  function failure(error: unknown, actionId: string, replyKey?: string): EphemeralAnswer {
    const details: SealedPayload = { ok: false, error: describeError(error) };
    const code = wireCode(details.error.code);
    if (!replyKey) return { ok: false, code };
    try {
      return { ok: false, code, sealed: seal(replyKey, actionId, details, { maxBytes: sealMaxBytes }) };
    } catch {
      // The details do not fit (a very long message): the code alone still tells the requester.
      return { ok: false, code };
    }
  }

  async function run(delivery: Delivery): Promise<EphemeralAnswer> {
    const { actionId, replyKey } = delivery;
    const received = now();
    let verified: EphemeralVerified;
    try {
      verified = await verify(delivery, received);
    } catch (error) {
      log(`[sql-browser] ephemeral read action ${actionId} refused: ${logText(error, [])}`);
      return failure(error, actionId);
    }
    const { slug } = verified;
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
      log(`[sql-browser] ephemeral ${slug} ${actionId} success`);
      return { ok: true, sealed };
    } catch (error) {
      log(`[sql-browser] ephemeral ${slug} ${actionId} failed: ${logText(error, secrets)}`);
      return failure(scrub(error, secrets), actionId, replyKey);
    }
  }

  return async (payload) => {
    const delivery = deliveryOf(payload);
    if (!delivery) {
      log("[sql-browser] an execution delivery with a malformed action id, link id, slug, requester, digest or reply key was refused");
      return { ok: false, code: "BAD_REQUEST" };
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
