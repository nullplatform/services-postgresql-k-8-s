/**
 * The query explorer's reads as SYNCHRONOUS link actions: `describe-database` and `run-query` declare
 * `"annotations": { "execution": "sync", "persist_result": false, "timeout_ms": 20000 }`
 * (postgres-db/specs/links/database-user/actions). The plugin creates one with its parameters;
 * service-api notifies nobody when it reaches `pending` (after any approval). Its creator then calls
 * `POST /link/{id}/action/{id}/execute` with `{ execution_input: { reply_key } }`, a public key made
 * for that one call, from any tab and at any later time: service-api reserves the action for that
 * execution, storing `results: { execution_input, execution_expires_at }` and leaving it `pending`, and
 * delivers the execution here synchronously, with identifiers only:
 *
 *   `{ action: "service:action:execute", id, type, entity_nrn, created_by, requested_by,
 *      execution_expires_at, specification: { id, slug }, link: { id, entity_nrn, specification: { id, slug } },
 *      service: { ... } }`
 *
 * This worker moves the action: `pending` to `in_progress` (the claim) right before the read runs, and
 * to `success` or `failed` (the close) before it answers. The answer is one JSON object on stdout.
 * service-api hands it back to the caller in the same call as the action's results; the close carries
 * the status and, for a failure, its code, never the answer.
 *
 *   `{ "sealed": {v,epk,iv,ct} }`  or  `{ "error": { "code": "QUERY_FAILED" }, "sealed"?: {...} }`
 *
 * A top-level `error` is what makes it a failure. `code` is always `^[A-Z][A-Z0-9_]{0,63}$`; the rows,
 * the schema and the database's words are only inside `sealed`. The delivery only says WHICH action to
 * answer and who asked; the parameters and the reply key are the action's own. Per delivery, failing
 * closed:
 *
 *   1. the execution (the action id and its `execution_expires_at`) is taken in this process before the
 *      first await.
 *   2. verify, from service-api (`GET /link/{id}/action/{id}`, never cached): the action is this
 *      link's and `pending`; it was created by the user the delivery names as `requested_by`; its
 *      specification is one of the link specification's reads, the slug the delivery names, and a
 *      sync one whose result is not persisted; the link is active (or updating); the execution
 *      that holds it is the delivery's, by `execution_expires_at`, with a usable `reply_key`. A miss
 *      answers its code alone and leaves the action as it is.
 *   3. the parameters follow the read's rules (protocol.ts); `/authz`: the creator holds
 *      `service:link:read` at the link's NRN; the link's connection resolves; run-query's statement
 *      classifies as a read (readAction.ts).
 *   4. a turn on the database (postgres.ts) and, with it in hand and before the connection opens, the
 *      claim: PATCH `in_progress`, which service-api accepts once, and only while the execution lasts.
 *      What it answers holds the reply key the answer is sealed to and the parameters the read runs
 *      with. Refused (409), nothing runs: CLAIM_LOST, the code alone. With no clear answer it may have
 *      been stored: the action, read again, says whether it was.
 *   5. the database, exactly as a durable read, READ ONLY. `describe-health` (the health check, healthDatabase.ts)
 *      goes through the same steps with its own permission, its own limits and its own connection.
 *   6. the answer sealed (seal.ts v1, bound to the action id), the close, tried until it is stored or
 *      the time to answer runs out, and then the answer.
 *
 * What ends an execution before the claim leaves the action `pending`, to be executed again: no turn on
 * the database (WORKER_BUSY), no time left (EXECUTION_EXPIRED), a link or a platform not ready. Only a
 * refusal any execution would get (FINAL_REFUSALS) claims the action too, to close it `failed`.
 *
 * service-api waits the specification's `timeout_ms`, counted here from the delivery's arrival: the two
 * clocks are never compared. The database step (the wait for a turn and the claim included) gets what is
 * left of it, less CLOSE_TIMEOUT_MS for the close and ANSWER_MARGIN_MS for the answer to travel back; a
 * read still running when it ends is stopped (QUERY_TIMEOUT).
 *
 * Nothing of the statement, the reply key, the rows or the database's words is logged.
 */
import type { DatabaseConnection, ResolveConnection } from "./connection";
import { fitHealth } from "./health";
import type { HealthDatabase, HealthRequest } from "./healthDatabase";
import { codeOf, logText } from "./logText";
import { type LinkAction, type LinkActionReport, type Platform, PlatformError, type Specification } from "./platform";
import type { Database, QueryResult } from "./postgres";
import { CommandError, HEALTH_ACTION, SYNC_READ_ACTIONS, type SyncReadActionSlug, type SyncReadParameters, isSyncReadSpecification, parseSyncReadParameters, syncTimeoutMs } from "./protocol";
import { ID, LINK_PERMISSION, type Verified, checkPermission, describeError, fitRows, record, runOnDatabase, scrub } from "./readAction";
import { SEALED_MAX_BYTES, type Sealed, type SealedPayload, checkReplyKey, seal } from "./seal";

/** The action service-api delivers a synchronous action's execution under. */
export const EXECUTE_ACTION = "service:action:execute";

/** The form of every `error.code` this worker answers. */
export const WIRE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Kept out of the execution's time for the answer to travel back (stdout, the agent,
 * notifications-api) before service-api stops waiting for it.
 */
export const ANSWER_MARGIN_MS = 2_000;

/** How long one try of the close may take; kept out of the database step's time, so that the first one always fits. */
export const CLOSE_TIMEOUT_MS = 2_000;

/** How long one try of the claim may take: a turn on the database is held meanwhile. */
export const CLAIM_TIMEOUT_MS = 5_000;

/** How long one try of reading the action again may take, after a claim with no clear answer. */
export const REREAD_TIMEOUT_MS = 2_000;

/** The wait before each new try of a call that service-api did not answer, or answered with a 5xx: 0.2 s, then twice the last one, up to 1 s. */
const backoffMs = (attempt: number): number => Math.min(200 * 2 ** attempt, 1_000);

/** Whether service-api refused a call (4xx): it did nothing, and would refuse it again. After any other error it may have done it. */
const isRefusal = (error: unknown): error is PlatformError => error instanceof PlatformError && error.status < 500;

/**
 * The refusals any later execution of the action would get as well: the parameters, the creator's permission, a
 * statement that is not a read, a service that is not this worker's. They end the action `failed`; every other
 * refusal before the claim leaves it `pending`.
 */
export const FINAL_REFUSALS: readonly string[] = ["BAD_REQUEST", "LINK_ACCESS_DENIED", "WRITE_STATEMENT", "DESTRUCTIVE_STATEMENT", "SERVICE_NOT_SUPPORTED"];

const isSyncReadSlug = (slug: unknown): slug is SyncReadActionSlug => (SYNC_READ_ACTIONS as readonly unknown[]).includes(slug);

/** Whether a payload is a synchronous execution: by its action alone, so that none ever reaches a durable route. */
export function isSyncPayload(payload: Record<string, unknown>): boolean {
  return payload.action === EXECUTE_ACTION;
}

/** What the worker answers an execution with, on stdout: the only place the answer ever is. `error` makes it a failure. */
export type SyncAnswer = { sealed: Sealed; error?: undefined } | { error: { code: string }; sealed?: Sealed };

/** `signal`: aborted when the agent gives up on the delivery, or the worker stops. */
export type SyncActionHandler = (payload: Record<string, unknown>, context?: { signal?: AbortSignal }) => Promise<SyncAnswer>;

/** What runs `describe-health`, and what its creator must hold at the link's NRN. */
export interface HealthCheck {
  database: HealthDatabase;
  permission: string;
}

export interface SyncActionOptions {
  platform: Platform;
  database: Database;
  resolveConnection: ResolveConnection;
  /** The health check; without it every `describe-health` is refused as HEALTH_DISABLED, and stays `pending`. */
  health?: HealthCheck;
  /** The worker's log (stderr): ids, slugs and codes only. */
  log?: (text: string) => void;
  /** The most bytes of plaintext one sealed answer holds (SEALED_MAX_BYTES); the tests lower it. */
  sealMaxBytes?: number;
  /** The clock the execution's time is counted with; the tests set it. */
  now?: () => number;
  /** Waits between tries; the tests move their clock instead. */
  sleep?: (ms: number) => Promise<void>;
}

/** What the delivery says: which action, and who asked. */
interface Delivery {
  actionId: string;
  linkId: string;
  slug: string;
  requestedBy: string;
  /** Which execution of the action it is: the `execution_expires_at` service-api stored for it. */
  expiresAt: unknown;
}

/** The action as verified, still `pending`. */
interface SyncVerified extends Pick<Verified, "link" | "createdBy"> {
  slug: SyncReadActionSlug;
  /** As stored: checked once the delivery is known to be the action's. */
  parameters: unknown;
  /** The key of the execution that holds the action: its `results.execution_input.reply_key`. */
  replyKey: string;
  /** When, on this worker's clock, the action must be closed for the answer to reach service-api in time. */
  closeBy: number;
}

/** The delivery's identifiers, when every one is well formed. */
function deliveryOf(payload: Record<string, unknown>): Delivery | undefined {
  const actionId = payload.id;
  const linkId = record(payload.link)?.id;
  const slug = record(payload.specification)?.slug;
  const requestedBy = payload.requested_by;
  if (typeof actionId !== "string" || !ID.test(actionId) || typeof linkId !== "string" || !ID.test(linkId)) return undefined;
  if (typeof slug !== "string" || typeof requestedBy !== "string" || !requestedBy) return undefined;
  return { actionId, linkId, slug, requestedBy, expiresAt: payload.execution_expires_at };
}

/** A code in the wire form; every code this worker raises already is one. */
const wireCode = (code: string): string => (WIRE_CODE.test(code) ? code : "WORKER");

/** The reply key the execute call stored on the action, when an answer can be sealed to it. */
function replyKeyOf(action: LinkAction): string {
  const replyKey = record(record(action.results)?.execution_input)?.reply_key;
  if (typeof replyKey !== "string") throw new CommandError("execution_input.reply_key is required (the 43-character base64url public key the answer is sealed to)", 400);
  checkReplyKey(replyKey);
  return replyKey;
}

const checkHealth = ({ database }: HealthCheck, connection: DatabaseConnection, { scope }: SyncReadParameters, request: HealthRequest) => database.check(connection, scope!, request);

export function createSyncActionHandler({ platform, database, resolveConnection, health, log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES, now = Date.now, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) }: SyncActionOptions): SyncActionHandler {
  // In this process, an execution is taken before the first await: a second delivery of it while the
  // first runs is refused. Released with the answer. By execution and not by action, so that a late
  // delivery of an earlier one does not turn the current one away.
  const running = new Set<string>();

  /** The action and the link as service-api has them; see (2) above. */
  async function verify({ actionId, linkId, slug: deliveredSlug, requestedBy, expiresAt: deliveredExpiry }: Delivery, received: number): Promise<SyncVerified> {
    const action = await platform.getLinkAction(linkId, actionId);
    if (String(action.link_id ?? "") !== linkId) throw new CommandError(`action ${actionId} is not an action of link ${linkId}`, 403, "NOT_A_READ_ACTION");
    if (action.status !== "pending") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not pending`, 409, "ACTION_NOT_PENDING");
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
    if (!isSyncReadSlug(slug) || slug !== deliveredSlug) throw new CommandError(`action ${actionId} is not one of the link's read actions (${SYNC_READ_ACTIONS.join(", ")})`, 403, "NOT_A_READ_ACTION");
    if (!isSyncReadSpecification(specification)) throw new CommandError(`action ${actionId} is not a synchronous one whose result is not persisted`, 409, "ACTION_NOT_SYNC");
    if (link.status !== "active" && link.status !== "updating") throw new CommandError(`link ${linkId} is not active (status ${link.status ?? "unknown"})`, 409, "LINK_NOT_READY");
    const storedExpiry = record(action.results)?.execution_expires_at;
    if (typeof storedExpiry !== "string" || storedExpiry !== deliveredExpiry) throw new CommandError(`the execution delivered does not hold action ${actionId}`, 409, "EXECUTION_EXPIRED");
    // Counted from the delivery's arrival, on this worker's clock alone: `execution_expires_at` is on
    // service-api's, which refuses a claim that comes too late.
    const closeBy = received + syncTimeoutMs(specification) - ANSWER_MARGIN_MS;
    return { link, slug, parameters: action.parameters, replyKey: replyKeyOf(action), createdBy, closeBy };
  }

  /** A failure: its code, and its details sealed once the action, and so its key, is verified. */
  function failure(error: unknown, actionId: string, replyKey?: string): SyncAnswer {
    const details: SealedPayload = { ok: false, error: describeError(error) };
    const code = wireCode(details.error.code);
    if (!replyKey) return { error: { code } };
    try {
      return { error: { code }, sealed: seal(replyKey, actionId, details, { maxBytes: sealMaxBytes }) };
    } catch {
      // The details do not fit (a very long message): the code alone still tells the requester.
      return { error: { code } };
    }
  }

  /** Makes a call until service-api answers it, or `by` comes. The first try has its whole time; the others, what is left. */
  async function untilAnswered<T>(call: (timeoutMs: number) => Promise<T>, timeoutMs: number, by: number): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call(attempt === 0 ? timeoutMs : Math.min(timeoutMs, by - now()));
      } catch (error) {
        if (isRefusal(error) || now() + backoffMs(attempt) >= by) throw error;
        await sleep(backoffMs(attempt));
      }
    }
  }

  /**
   * Moves the action to `in_progress`, and answers it as service-api left it. A 409 is another delivery's
   * claim, or an execution whose time is over. A claim with no clear answer may have been stored, so the
   * action is read again: `in_progress` for this execution, the claim is this one; still `pending` for it,
   * it is claimed again.
   */
  async function claim({ linkId, actionId, expiresAt }: Delivery, claimBy: number): Promise<LinkAction> {
    const lost = () => new CommandError(`service-api refused the claim of action ${actionId}`, 409, "CLAIM_LOST");
    const unanswered = (error: unknown) => (error instanceof PlatformError ? error : new PlatformError(`the claim of action ${actionId} got no answer (${(error as Error)?.message ?? String(error)})`));
    for (let attempt = 0; ; attempt++) {
      let failed: unknown;
      try {
        return await platform.moveLinkAction(linkId, actionId, { status: "in_progress" }, Math.ceil(Math.min(claimBy - now(), CLAIM_TIMEOUT_MS)));
      } catch (error) {
        const conflict = isRefusal(error) && error.status === 409;
        // Past the first try, a 409 may be an earlier one of this claim, stored after the action was read.
        if (conflict && attempt === 0) throw lost();
        if (isRefusal(error) && !conflict) throw error;
        failed = conflict ? lost() : unanswered(error);
      }
      log(`[sql-browser] the claim of sync read action ${actionId} is not clear, reading it again: ${logText(failed, [])}`);
      const action = await untilAnswered((timeoutMs) => platform.getLinkAction(linkId, actionId, Math.ceil(timeoutMs)), REREAD_TIMEOUT_MS, claimBy).catch((error: unknown) => {
        throw unanswered(error);
      });
      if (record(action.results)?.execution_expires_at !== expiresAt) throw lost();
      if (action.status === "in_progress") return action;
      if (action.status !== "pending") throw lost();
      if (failed instanceof CommandError || now() + backoffMs(attempt) >= claimBy) throw failed;
      await sleep(backoffMs(attempt));
    }
  }

  /** Ends the action this run claimed. It never throws: the read ran, and its answer goes out whether or not the action could be closed. */
  async function close({ linkId, actionId }: Delivery, report: LinkActionReport, closeBy: number): Promise<void> {
    try {
      await untilAnswered((timeoutMs) => platform.moveLinkAction(linkId, actionId, report, Math.ceil(timeoutMs)), CLOSE_TIMEOUT_MS, closeBy);
    } catch (error) {
      log(`[sql-browser] sync read action ${actionId} could not be closed as ${report.status}: ${logText(error, [])}`);
    }
  }

  async function run(delivery: Delivery, signal?: AbortSignal): Promise<SyncAnswer> {
    const { actionId } = delivery;
    const received = now();
    let verified: SyncVerified;
    try {
      verified = await verify(delivery, received);
    } catch (error) {
      log(`[sql-browser] sync read action ${actionId} refused: ${logText(error, [])}`);
      return failure(error, actionId);
    }
    const { link, slug, closeBy } = verified;
    const secrets: string[] = [];
    let replyKey: string | undefined = verified.replyKey;
    let claimed = false;
    const timeLeft = () => {
      const left = closeBy - CLOSE_TIMEOUT_MS - now();
      if (left <= 0) throw new CommandError(`the time to answer action ${actionId} ran out before the database was asked`, 409, "EXECUTION_EXPIRED");
      return left;
    };
    /** The claim; from here on the answer is sealed to the key it returned, or to none. */
    const take = async (leftMs: number): Promise<LinkAction> => {
      replyKey = undefined;
      const action = await claim(delivery, now() + leftMs);
      claimed = true;
      replyKey = replyKeyOf(action);
      return action;
    };
    try {
      const parameters = parseSyncReadParameters(slug, verified.parameters);
      if (slug === HEALTH_ACTION && !health) throw new CommandError("the health check is turned off on this worker", 409, "HEALTH_DISABLED");
      await checkPermission(platform, delivery.linkId, verified, slug === HEALTH_ACTION ? health!.permission : LINK_PERMISSION[slug]);
      const connection = await resolveConnection(link);
      // Known to the scrubber from here on, whatever fails next.
      secrets.push(connection.password);
      const onTurn = async (leftMs: number) => {
        const stored = parseSyncReadParameters(slug, (await take(leftMs)).parameters);
        // What runs is what the claim returned: the statement was classified before it.
        if (stored.sql !== parameters.sql || stored.limit !== parameters.limit || stored.scope !== parameters.scope) throw new CommandError(`the parameters of action ${actionId} changed while it was being executed`, 400);
      };
      let data =
        slug === HEALTH_ACTION
          ? fitHealth(await checkHealth(health!, connection, parameters, { timeLeftMs: timeLeft(), onTurn, signal, note: (text) => log(`[sql-browser] ${slug} ${actionId}: ${text}`) }), sealMaxBytes)
          : await runOnDatabase(database, { slug, parameters }, connection, { timeLeftMs: timeLeft(), onTurn });
      if (slug === "run-query") {
        const fitted = fitRows(data as QueryResult, sealMaxBytes);
        if (!fitted) throw new CommandError(`the answer's columns alone take more than the ${sealMaxBytes} bytes one answer may hold`, 413, "RESULT_TOO_LARGE");
        data = fitted;
      }
      const sealed = seal(replyKey!, actionId, { ok: true, data }, { maxBytes: sealMaxBytes });
      await close(delivery, { status: "success" }, closeBy);
      log(`[sql-browser] sync ${slug} ${actionId} success`);
      return { sealed };
    } catch (raised) {
      let error = raised;
      if (!claimed && FINAL_REFUSALS.includes(codeOf(error))) {
        try {
          await take(timeLeft());
        } catch (refused) {
          error = refused;
        }
      }
      log(`[sql-browser] sync ${slug} ${actionId} ${claimed ? "failed" : "not run"}: ${logText(error, secrets)}`);
      const answer = failure(scrub(error, secrets), actionId, replyKey);
      if (claimed) await close(delivery, { status: "failed", results: { error: { code: answer.error!.code } } }, closeBy);
      return answer;
    }
  }

  return async (payload, context) => {
    const delivery = deliveryOf(payload);
    if (!delivery) {
      log("[sql-browser] an execution delivery with a malformed action id, link id, slug or requester was refused");
      return { error: { code: "BAD_REQUEST" } };
    }
    const { actionId } = delivery;
    const execution = `${actionId} ${String(delivery.expiresAt)}`;
    if (running.has(execution)) return failure(new CommandError(`action ${actionId} is already being executed by this worker`, 409, "ALREADY_TAKEN"), actionId);
    running.add(execution);
    try {
      return await run(delivery, context?.signal);
    } finally {
      running.delete(execution);
    }
  };
}
