/**
 * The query explorer's reads, as link actions of the database's link: `describe-database` and
 * `run-query` (postgres-db/specs/links/database-user/actions/*.json.tpl). The plugin creates one with a fresh `reply_key`;
 * service-api notifies the agent once it is `pending` (after any approval configured on
 * `service:action:create`), and the notification reaches this worker as the action's context:
 *
 *   `{ id, action: "service:action:create" | "service:action:update", specification: { id, slug: "run-query" },
 *      link: { id, specification: {...} }, service: {...}, parameters, ... }`
 *
 * As for run-statement (statement.ts), the envelope only says WHICH action this is: the action, its
 * specification and its parameters are read back from service-api. Then, per delivery:
 *
 *   1. verify: the action is `pending`, its specification is the link's own read action of that
 *      slug and not ephemeral (an ephemeral one runs only through ephemeral.ts), the link is active
 *      (or updating), the parameters are valid and the action names its creator. Anything else is
 *      left alone (`ignored`), except refusals any run would make the same way (BAD_REQUEST,
 *      LINK_ACCESS_DENIED for no creator), which fail the action with their code.
 *   2. a light claim: PATCH `in_progress` with a random claim token. No settle and read-back as
 *      run-statement does: a duplicate read is harmless, and only the run whose claim is still
 *      stored reports (step 5).
 *   3. `/authz`: the creator holds the read permission at the link's NRN (permissions.ts:
 *      `service:link:read` unless SQL_BROWSER_PERMISSION_READ names another; service-api lets anyone
 *      with `service:action:create` on the link create the action).
 *   4. the database: run-query classifies the statement (a write is refused with the code the
 *      plugin offers run-statement for) and runs it READ ONLY with `limit + 1` rows and 512 KiB of
 *      rows; describe-database lists the user schemas.
 *   5. the result, or the error with the database's own words, is SEALED to the reply key
 *      (seal.ts) and reported only if the action is still `in_progress` with this run's claim. The
 *      read-back and the report are each tried again with REPORT_RETRY_MS's waits; an action that
 *      cannot be read back, or whose report keeps being refused, is reported as REPORT_FAILED, so
 *      it does not stay `in_progress`.
 *
 * What stays in clear on the action, readable by anyone with `service:action:read` on the link: its
 * parameters (the SQL text, the limit, the reply key, which is a public key), its creator, status
 * and timestamps, the claim token, a generic message and, when it failed, `results.error.code`. The
 * rows, the schema and the database's messages are only in `results.sealed`. Nothing of the
 * statement, its rows or the database's words is logged.
 */
import { randomUUID } from "node:crypto";
import { classify } from "./classify";
import type { DatabaseConnection, ResolveConnection } from "./connection";
import { type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError, REPORT_RETRY_MS } from "./platform";
import { codeOf, logText } from "./logText";
import type { LinkPermissions } from "./permissions";
import { type Database, type QueryResult, QueryError, type RequestOptions, redact } from "./postgres";
import { CommandError, type QueryParameters, READ_ACTIONS, type ReadActionSlug, type ReadParameters, isEphemeral, parseReadParameters } from "./protocol";
import { SEALED_MAX_BYTES, type Sealed, type SealedPayload, checkReplyKey, seal } from "./seal";

/** Which configured permission (permissions.ts) the user who created the action must hold at the link's NRN, per read. */
export const LINK_PERMISSION: Record<ReadActionSlug, keyof LinkPermissions> = {
  "describe-database": "read",
  "run-query": "read",
};

export const ID = /^[A-Za-z0-9-]{1,64}$/;
export const record = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined);
export const isReadSlug = (slug: unknown): slug is ReadActionSlug => (READ_ACTIONS as readonly unknown[]).includes(slug);

/**
 * Whether a payload is a read link action: its specification's slug is one of the read slugs. Its
 * action id and link are the handler's to check: a notification without them is answered `ignored`.
 */
export function isReadActionPayload(payload: Record<string, unknown>): boolean {
  return isReadSlug(record(payload.specification)?.slug);
}

/** What the agent is told: never the statement, the rows or the database's words. */
export interface ReadOutcome {
  action_id: string;
  status: "success" | "failed" | "ignored";
  code?: string;
  message: string;
}

export type ReadActionHandler = (payload: Record<string, unknown>) => Promise<ReadOutcome>;

export interface Verified {
  link: Link;
  slug: ReadActionSlug;
  parameters: ReadParameters;
  /** The user service-api recorded as the action's creator. */
  createdBy: string;
}

/**
 * The action as service-api has it: `pending`, of the read action specification of the link's own
 * specification, on a link that is active, never run, with valid parameters and a creator.
 */
async function verify(platform: Platform, linkId: string, actionId: string): Promise<Verified> {
  const action = await platform.getLinkAction(linkId, actionId);
  // `pending_create`: an approval holds it. Anything else: another run has it, or it ended.
  if (action.status !== "pending") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not pending`, 409, "ACTION_NOT_PENDING");
  const link = await platform.getLink(linkId, { secrets: false });
  if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
  const specification = (await platform.listLinkActionSpecifications(link.specification_id)).find((spec) => spec.id === action.specification_id);
  const slug = specification?.slug;
  if (!isReadSlug(slug)) throw new CommandError(`action ${actionId} is not one of the link's read actions (${READ_ACTIONS.join(", ")})`, 403, "NOT_A_READ_ACTION");
  // An ephemeral action runs only through its execute call (ephemeral.ts): this delivery leaves it alone.
  if (isEphemeral(specification)) throw new CommandError(`action ${actionId} is ephemeral: it runs only through its execute call`, 409, "ACTION_IS_EPHEMERAL");
  if (link.status !== "active" && link.status !== "updating") throw new CommandError(`link ${linkId} is not active (status ${link.status ?? "unknown"})`, 409, "LINK_NOT_READY");
  // At most once: a run leaves its claim (or a refusal) in `results`, and service-api merges results
  // key by key, so no PATCH removes them. A `pending` action with results was set back to pending.
  if (record(action.results) && Object.keys(action.results!).length > 0) throw new CommandError(`action ${actionId} already ran`, 409, "ACTION_ALREADY_RUN");
  const parameters = parseReadParameters(slug, action.parameters);
  // A key no result can be sealed to is refused now, not after the database did the work.
  checkReplyKey(parameters.replyKey);
  // Nobody to ask the permission for: refused, like a request with no user.
  if (typeof action.created_by !== "string" || !action.created_by) throw new CommandError(`action ${actionId} names no user who created it`, 403, "LINK_ACCESS_DENIED");
  return { link, slug, parameters, createdBy: action.created_by };
}

/**
 * The user who created the action holds the read's permission at the link's own NRN: by default
 * the same check the services API makes to read the link. A check that cannot be made refuses.
 */
export async function checkPermission(platform: Platform, permissions: LinkPermissions, linkId: string, { link, slug, createdBy }: Pick<Verified, "link" | "slug" | "createdBy">): Promise<void> {
  if (typeof link.entity_nrn !== "string" || !link.entity_nrn) throw new CommandError(`link ${linkId} has no NRN to check permissions at`, 403, "LINK_ACCESS_DENIED");
  const permission = permissions[LINK_PERMISSION[slug]];
  let granted: boolean;
  try {
    granted = await platform.isActionGranted(createdBy, permission, link.entity_nrn);
  } catch (error) {
    if (error instanceof PlatformError && error.code === "NO_CREDENTIALS") throw error;
    throw new PlatformError(`the permission of user ${createdBy} on link ${linkId} could not be checked (${(error as Error)?.message ?? String(error)})`, 502, "PERMISSION_CHECK_FAILED");
  }
  if (!granted) throw new CommandError(`user ${createdBy} may not ${slug} on link ${linkId}: it needs ${permission} on the link`, 403, "LINK_ACCESS_DENIED");
}

/**
 * A write never runs as a read: it is the link's `run-statement` action, which approvals can gate.
 * The code says which `kind` that action has to declare; the plugin offers it by these codes.
 */
const writeRefused = (kind: "write" | "destructive", verb: string | null, reasons: string[]) =>
  kind === "write"
    ? new QueryError(`this statement writes (${verb}): run it as the link's run-statement action with kind "write"`, 409, "WRITE_STATEMENT")
    : new QueryError(`this statement changes or removes data, or acts on the server (${reasons.join(", ") || verb}): run it as the link's run-statement action with kind "destructive"`, 409, "DESTRUCTIVE_STATEMENT");

export async function runOnDatabase(database: Database, { slug, parameters }: { slug: ReadActionSlug; parameters: QueryParameters }, connection: DatabaseConnection, options?: RequestOptions): Promise<unknown> {
  if (slug === "describe-database") return database.describe(connection, options);
  const sql = parameters.sql!;
  const { kind, verb, reasons } = classify(sql);
  if (kind !== "read") throw writeRefused(kind, verb, reasons);
  try {
    return await database.query(connection, sql, parameters.limit!, "read", options);
  } catch (error) {
    // A read the database refused as a write (a function with side effects): treated as destructive.
    if (error instanceof QueryError && error.code === "READ_ONLY") throw writeRefused("destructive", verb, ["a write inside a read"]);
    throw error;
  }
}

/** The same error with every secret removed from its message. */
export function scrub(error: unknown, secrets: string[]): unknown {
  if (error instanceof CommandError) return new CommandError(redact(error.message, secrets), error.status, error.code);
  if (error instanceof PlatformError) return new PlatformError(redact(error.message, secrets), error.status, error.code);
  if (error instanceof QueryError) return new QueryError(redact(error.message, secrets), error.status, error.code, error.position, error.sqlstate);
  return new Error(redact((error as Error)?.message ?? String(error), secrets));
}

export type SealedError = Extract<SealedPayload, { ok: false }>["error"];

/** An error as the requester reads it, sealed: the database's own message, SQLSTATE and position included. */
export function describeError(error: unknown): SealedError {
  if (error instanceof QueryError) return { status: error.status, code: error.code, message: error.message, ...(error.position === undefined ? {} : { position: error.position }), ...(error.sqlstate === undefined ? {} : { sqlstate: error.sqlstate }) };
  if (error instanceof CommandError || error instanceof PlatformError) return { status: error.status, code: error.code, message: error.message };
  return { status: 500, code: "WORKER", message: (error as Error)?.message ?? String(error) };
}


const byteSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

/**
 * run-query's answer cut, from its last row, to what one sealed result holds (the rows' own cap is
 * 512 KiB, so columns and cut cells can take it past the plaintext cap). Undefined when not even
 * its columns fit.
 */
export function fitRows(result: QueryResult, maxBytes: number): QueryResult | undefined {
  const fits = (data: QueryResult) => byteSize({ ok: true, data }) <= maxBytes;
  if (fits(result)) return result;
  const first = (count: number): QueryResult => ({ ...result, rows: result.rows.slice(0, count), row_count: count, truncated: true, cut_cells: result.cut_cells.filter(([row]) => row < count) });
  if (!fits(first(0))) return undefined;
  // The largest count of leading rows that fits: the size grows with the count.
  let low = 0;
  let high = result.rows.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(first(middle))) low = middle;
    else high = middle - 1;
  }
  return first(low);
}

const message = (level: "info" | "error", text: string) => ({ level, message: text, timestamp: Date.now() });
/** The only words the action keeps in clear about how a read went. */
const DONE: Record<ReadActionSlug, string> = { "describe-database": "the database was described; the result is sealed to the requester", "run-query": "the query ran; the result is sealed to the requester" };

export interface ReadActionOptions {
  platform: Platform;
  database: Database;
  resolveConnection: ResolveConnection;
  /** What the creator is asked for (permissions.ts). */
  permissions: LinkPermissions;
  log?: (text: string) => void;
  /** The most bytes of plaintext one sealed result holds (SEALED_MAX_BYTES); the tests lower it. */
  sealMaxBytes?: number;
  /** The waits before each new try of the read-back and of the final report (REPORT_RETRY_MS); the tests use zeros. */
  reportRetryMs?: readonly number[];
}

export function createReadActionHandler({ platform, database, resolveConnection, permissions, log = (text: string) => console.error(text), sealMaxBytes = SEALED_MAX_BYTES, reportRetryMs = REPORT_RETRY_MS }: ReadActionOptions): ReadActionHandler {
  // In this process, an action id is taken before the first await, so a second delivery while the
  // first is being checked finds it taken. Released when the run ends: by then service-api no
  // longer has it `pending`, or has its results, and that is what turns any later delivery away.
  const claimed = new Set<string>();

  async function run(linkId: string, actionId: string): Promise<ReadOutcome> {
    let verified: Verified;
    try {
      verified = await verify(platform, linkId, actionId);
    } catch (error) {
      const code = codeOf(error);
      log(`[sql-browser] read action ${actionId} not run: ${logText(error, [])}`);
      // Refusals any run would make the same way: reported, without a claim and with the code only.
      if (code === "BAD_REQUEST" || code === "LINK_ACCESS_DENIED") {
        await platform.updateLinkAction(linkId, actionId, { status: "failed", results: { error: { code } }, messages: [message("error", `refused: ${code}`)] });
        return { action_id: actionId, status: "failed", code, message: `refused: ${code}` };
      }
      // Not provably this worker's action to run: left alone, for a later notification to find.
      return { action_id: actionId, status: "ignored", code, message: `left alone: ${code}` };
    }
    const { slug, parameters } = verified;

    const token = randomUUID();
    try {
      await platform.updateLinkAction(linkId, actionId, { status: "in_progress", results: { claim: token }, messages: [message("info", `${slug} started`)] });
    } catch (error) {
      log(`[sql-browser] ${slug} ${actionId} not claimed: ${logText(error, [])}`);
      return { action_id: actionId, status: "ignored", code: codeOf(error), message: "the action could not be claimed" };
    }

    const secrets: string[] = [];
    let payload: SealedPayload;
    try {
      // Before anything touches the database; after the claim, so only a run that holds the action reports a refusal.
      await checkPermission(platform, permissions, linkId, verified);
      const connection = await resolveConnection(verified.link);
      // Known to the scrubber from here on, whatever fails next.
      secrets.push(connection.password);
      const data = await runOnDatabase(database, verified, connection);
      if (slug === "run-query") {
        const fitted = fitRows(data as QueryResult, sealMaxBytes);
        if (!fitted) throw new CommandError(`the answer's columns alone take more than the ${sealMaxBytes} bytes one action may keep`, 413, "RESULT_TOO_LARGE");
        payload = { ok: true, data: fitted };
      } else {
        payload = { ok: true, data };
      }
    } catch (error) {
      log(`[sql-browser] ${slug} ${actionId} failed: ${logText(error, secrets)}`);
      payload = { ok: false, error: describeError(scrub(error, secrets)) };
    }

    let report: LinkActionReport | undefined;
    if (payload.ok) {
      try {
        report = { status: "success", results: { sealed: seal(parameters.replyKey, actionId, payload, { maxBytes: sealMaxBytes }) }, messages: [message("info", DONE[slug])] };
      } catch (error) {
        log(`[sql-browser] ${slug} ${actionId} failed: ${logText(error, secrets)}`);
        payload = { ok: false, error: describeError(scrub(error, secrets)) };
      }
    }
    if (!payload.ok) {
      const { code } = payload.error;
      let sealed: Sealed | undefined;
      try {
        sealed = seal(parameters.replyKey, actionId, payload, { maxBytes: sealMaxBytes });
      } catch (error) {
        log(`[sql-browser] ${slug} ${actionId}: its error could not be sealed: ${logText(error, secrets)}`);
      }
      report = { status: "failed", results: { error: { code }, ...(sealed ? { sealed } : {}) }, messages: [message("error", `${slug} failed: ${code}`)] };
    }

    /** Ends the action as REPORT_FAILED, so the requester is not left polling; a failure to say even that is only logged. */
    const reportFailed = async (): Promise<ReadOutcome> => {
      try {
        await platform.updateLinkAction(linkId, actionId, { status: "failed", results: { error: { code: "REPORT_FAILED" } }, messages: [message("error", `${slug} failed: REPORT_FAILED`)] });
      } catch (again) {
        log(`[sql-browser] ${slug} ${actionId}: not even its failure could be reported: ${logText(again, secrets)}`);
      }
      return { action_id: actionId, status: "failed", code: "REPORT_FAILED", message: `${slug} failed: REPORT_FAILED` };
    };

    // Only the run whose claim is still stored reports: a later claim (a duplicate delivery) wins.
    let current: LinkAction | undefined;
    for (let attempt = 0; current === undefined; attempt++) {
      try {
        current = await platform.getLinkAction(linkId, actionId);
      } catch (error) {
        const wait = reportRetryMs[attempt];
        if (wait === undefined) {
          log(`[sql-browser] ${slug} ${actionId} could not be read back after ${attempt + 1} tries: ${logText(error, secrets)}`);
          return reportFailed();
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    if (current.status !== "in_progress" || record(current.results)?.claim !== token) {
      log(`[sql-browser] ${slug} ${actionId}: another run holds the action now; this result is dropped`);
      return { action_id: actionId, status: "ignored", code: "CLAIM_LOST", message: "another run holds the action; this run's result was dropped" };
    }
    const outcome = report!;
    for (let attempt = 0; ; attempt++) {
      try {
        await platform.updateLinkAction(linkId, actionId, outcome);
        break;
      } catch (error) {
        const wait = reportRetryMs[attempt];
        if (wait === undefined) {
          log(`[sql-browser] ${slug} ${actionId} could not be reported after ${attempt + 1} tries: ${logText(error, secrets)}`);
          // Not answered (the network): the report may have landed, so nothing overwrites it.
          if (!(error instanceof PlatformError)) return { action_id: actionId, status: "failed", code: "REPORT_FAILED", message: `${slug} could not be reported` };
          // Answered with a refusal (too large for the API, or invalid): the requester is told the code, not left polling.
          return reportFailed();
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    log(`[sql-browser] ${slug} ${actionId} ${outcome.status}`);
    const code = outcome.status === "failed" ? (outcome.results!.error as { code: string }).code : undefined;
    return { action_id: actionId, status: outcome.status as "success" | "failed", ...(code ? { code } : {}), message: outcome.messages![0]!.message };
  }

  return async (payload) => {
    const actionId = typeof payload.id === "string" ? payload.id : "";
    const linkId = String(record(payload.link)?.id ?? "");
    if (!ID.test(actionId) || !ID.test(linkId)) return { action_id: actionId, status: "ignored", code: "BAD_REQUEST", message: "the action or link id is missing or malformed" };
    if (claimed.has(actionId)) return { action_id: actionId, status: "ignored", code: "ALREADY_TAKEN", message: `action ${actionId} is already being run by this worker` };
    claimed.add(actionId);
    try {
      return await run(linkId, actionId);
    } finally {
      claimed.delete(actionId);
    }
  };
}
