/**
 * The link's `run-statement` action: every write of the query explorer. service-api creates it
 * (an approval configured on `service:action:create` may hold it first); once it is `pending`, the
 * notification reaches this worker as the action's context:
 *
 *   `{ id, action: "service:action:create" | "service:action:update", specification: { id, slug: "run-statement" },
 *      link: { id, specification: {...} }, service: {...}, parameters, ... }`
 *
 * (`service:action:update` is the one an approval replays.) As in link mode, the envelope only says
 * WHICH action this is: the action, its specification and its parameters are read back from
 * service-api. The declared `kind` is checked against the statement, so an approval rule that
 * relies on it ("checklist when kind is destructive") cannot be dodged by declaring `write`.
 *
 * service-api lets anyone with `service:action:create` on the link create the action, so the worker
 * asks for the permissions itself (STATEMENT_PERMISSIONS), for the user who created it. It then
 * claims the action on service-api before running it (see claim()), and reports on the action itself
 * (`in_progress`, then `success` or `failed` with results), the way `np link action update` does for
 * a bash workflow. The results are kept on the action, where anyone who can read the link's actions
 * reads them: they say what the statement did, never the rows it returned or the database's own words.
 */
import { randomUUID } from "node:crypto";
import { classify } from "./classify";
import type { ResolveConnection } from "./connection";
import { type Link, type LinkAction, type LinkActionReport, type Platform, PlatformError, REPORT_RETRY_MS } from "./platform";
import { type Database, QueryError, redact } from "./postgres";
import { logText } from "./logText";
import type { LinkPermissions } from "./permissions";
import { CommandError, SQL_MAX, isEphemeral } from "./protocol";

export const STATEMENT_ACTION = "run-statement";
export const STATEMENT_KINDS = ["write", "destructive"] as const;
export type StatementKind = (typeof STATEMENT_KINDS)[number];
/** Rows of a statement's answer (`RETURNING`) the worker reads whole; the rest are read and dropped, so the statement runs to its end. None is kept on the action. */
export const STATEMENT_RESULT_ROWS = 50;
/**
 * Which configured permissions (permissions.ts) the user who created the action must hold at the
 * link's NRN, every one of them. A statement commits on the link's database, so it writes through
 * the link (`write`: `service:link:write` by default, what the S3 browser asks for), and it can
 * answer with rows (`RETURNING`), which is what run-query asks `read` for. service-api checks
 * neither: creating a link action needs only `service:action:create` (`POST /link/{id}/action`).
 */
export const STATEMENT_PERMISSIONS = ["read", "write"] as const satisfies ReadonlyArray<keyof LinkPermissions>;
/** How long a claim is left to settle before it is read back; see claim(). */
export const CLAIM_SETTLE_MS = 1_000;

const ID = /^[A-Za-z0-9-]{1,64}$/;
const record = (x: unknown): Record<string, unknown> | undefined => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : undefined);

/**
 * Whether a payload is a run-statement link action: its specification's slug. Its action id and link
 * are the handler's to check: a notification without them is answered `ignored`.
 */
export function isStatementPayload(payload: Record<string, unknown>): boolean {
  return record(payload.specification)?.slug === STATEMENT_ACTION;
}

export interface StatementOutcome {
  action_id: string;
  status: "success" | "failed" | "ignored";
  message: string;
}

export type StatementHandler = (payload: Record<string, unknown>) => Promise<StatementOutcome>;

interface Verified {
  link: Link;
  sql: string;
  kind: StatementKind;
  runAs: "read" | "write";
  /** The user service-api recorded as the action's creator. */
  createdBy: string;
}

/**
 * The action as service-api has it, bound to this link and to the run-statement specification of
 * the link's own specification, still `pending`, never run, with a statement whose kind matches what it declares.
 */
async function verify(platform: Platform, linkId: string, actionId: string): Promise<Verified> {
  const action = await platform.getLinkAction(linkId, actionId);
  if (action.status !== "pending") throw new CommandError(`action ${actionId} is ${action.status ?? "unknown"}, not pending`, 409, "ACTION_NOT_PENDING");
  const link = await platform.getLink(linkId, { secrets: false });
  if (!link.specification_id) throw new CommandError(`link ${linkId} names no specification`, 409, "LINK_NOT_READY");
  const specification = (await platform.listLinkActionSpecifications(link.specification_id)).find((spec) => spec.id === action.specification_id);
  if (specification?.slug !== STATEMENT_ACTION) throw new CommandError(`action ${actionId} is not the link's ${STATEMENT_ACTION} action`, 403, "NOT_A_STATEMENT_ACTION");
  // A specification declared ephemeral is never run from a notification: the delivery is left alone.
  if (isEphemeral(specification)) throw new CommandError(`action ${actionId} is ephemeral: it runs only through its execute call`, 409, "ACTION_IS_EPHEMERAL");
  if (link.status !== "active" && link.status !== "updating") throw new CommandError(`link ${linkId} is not active (status ${link.status ?? "unknown"})`, 409, "LINK_NOT_READY");
  // At most once: a run leaves its claim (or a refusal) in `results`, and service-api merges results
  // key by key, so no PATCH removes them. A `pending` action with results was set back to pending.
  if (record(action.results) && Object.keys(action.results!).length > 0) throw new CommandError(`action ${actionId} already ran`, 409, "ACTION_ALREADY_RUN");

  const parameters = action.parameters ?? {};
  const sql = parameters.sql;
  if (typeof sql !== "string" || !sql.trim() || sql.length > SQL_MAX) throw new CommandError(`sql is required (one statement, up to ${SQL_MAX} characters)`, 400, "BAD_REQUEST");
  const kind = parameters.kind;
  if (!(STATEMENT_KINDS as readonly unknown[]).includes(kind)) throw new CommandError(`kind must be one of ${STATEMENT_KINDS.join(", ")}`, 400, "BAD_REQUEST");
  const found = classify(sql);
  // Declaring more than the statement does is allowed (stricter rules apply); declaring less is not.
  if (found.kind === "destructive" && kind !== "destructive") {
    throw new CommandError(`the statement changes or removes data, or acts on the server (${found.reasons.join(", ")}) but the action declares kind "${kind}"`, 400, "KIND_MISMATCH");
  }
  // Nobody to ask the permissions for: refused, like a request with no user.
  if (typeof action.created_by !== "string" || !action.created_by) throw new CommandError(`action ${actionId} names no user who created it`, 403, "STATEMENT_ACCESS_DENIED");
  // A statement that reads as a read runs in a read-only transaction, unless the action declares it
  // destructive: a write the classifier does not see (`WITH … INSERT`, a function that writes) then
  // runs under the destructive rules. Declared `write`, it stays read-only, and a write fails.
  const runAs = kind === "destructive" || found.kind !== "read" ? "write" : "read";
  return { link, sql, kind: kind as StatementKind, runAs, createdBy: action.created_by };
}

/**
 * The user who created the action holds every STATEMENT_PERMISSIONS at the link's own NRN (the
 * same `/authz` check readAction.ts makes for run-query). A check that cannot be made refuses.
 */
async function checkPermissions(platform: Platform, permissions: LinkPermissions, linkId: string, { link, createdBy }: Verified): Promise<void> {
  if (typeof link.entity_nrn !== "string" || !link.entity_nrn) throw new CommandError(`link ${linkId} has no NRN to check permissions at`, 403, "STATEMENT_ACCESS_DENIED");
  const missing: string[] = [];
  for (const permission of STATEMENT_PERMISSIONS.map((key) => permissions[key])) {
    let granted: boolean;
    try {
      granted = await platform.isActionGranted(createdBy, permission, link.entity_nrn);
    } catch (error) {
      throw new PlatformError(`the permissions of user ${createdBy} on link ${linkId} could not be checked (${(error as Error)?.message ?? String(error)})`, 502, "PERMISSION_CHECK_FAILED");
    }
    if (!granted) missing.push(permission);
  }
  if (missing.length) throw new CommandError(`user ${createdBy}, who created the action, may not run statements on link ${linkId}: it needs ${missing.join(" and ")} on the link`, 403, "STATEMENT_ACCESS_DENIED");
}

/**
 * Takes the action for this worker on service-api, so that two deliveries of its notification (a
 * replay, or two replicas) do not both run it. service-api has no conditional update: PATCH is a
 * read-merge-write with no version or etag, and moves an action to any status. So the claim is
 * as strong as reads around a write can make it: the action is read `pending` right before it is
 * PATCHed to `in_progress` with this run's token, then, once the claim has settled, read again: only
 * the run whose token is the one stored runs. Concurrent PATCHes leave the last writer's token, and
 * every claimer reads that same one back.
 *
 * Left open: two runs that both read `pending` before either PATCH lands, where one reads its own
 * token back before the other's PATCH lands. That needs the later run's read-then-PATCH to take
 * longer than the settle time, which a stalled worker or API can. Closing it needs a
 * compare-and-set on service-api (PATCH only from `pending`).
 */
async function claim(platform: Platform, linkId: string, actionId: string, kind: StatementKind, settle: () => Promise<void>): Promise<boolean> {
  const token = randomUUID();
  if ((await platform.getLinkAction(linkId, actionId)).status !== "pending") return false;
  await platform.updateLinkAction(linkId, actionId, { status: "in_progress", results: { claim: token }, messages: [message("info", `starting a ${kind} statement`)] });
  await settle();
  const after: LinkAction = await platform.getLinkAction(linkId, actionId);
  return after.status === "in_progress" && record(after.results)?.claim === token;
}

const message = (level: "info" | "error", text: string) => ({ level, message: text, timestamp: Date.now() });

/**
 * The classes of SQLSTATE (its first two characters, PostgreSQL's appendix A) the action names when
 * the database refuses a statement. Its own message is not kept: it can quote the values the
 * statement touched (`invalid input syntax for type integer: "…"`) or what a function raised.
 */
const SQLSTATE_CLASSES: Record<string, string> = {
  "0A": "a feature the database does not support",
  "21": "a cardinality violation",
  "22": "a data exception (a value of the wrong type or out of range)",
  "23": "an integrity constraint violation (a unique, foreign key, not-null or check constraint)",
  "25": "an invalid transaction state",
  "28": "an authorization failure",
  "2B": "a dependent object still exists",
  "3D": "an unknown database",
  "3F": "an unknown schema",
  "40": "a transaction rollback (a serialization failure or a deadlock)",
  "42": "a syntax error, an unknown object or a missing privilege",
  "53": "the database running out of resources",
  "54": "a limit of the database",
  "55": "an object not in the state the statement needs (locked, or in use)",
  "57": "the statement being stopped on the database",
  P0: "an error raised by a function",
};

/**
 * What a failed action keeps: the code, and a message the worker wrote. Text that comes from the
 * database (a refusal, a connection error naming its address) is replaced; where the explorer reads
 * something from it (the SQLSTATE and position of a refusal, the time limit), that part is kept in
 * the same form. The worker's log gets the code, SQLSTATE and position too, never the database's words (logText).
 */
function failure(error: unknown): { code: string; message: string } {
  if (error instanceof QueryError) {
    switch (error.code) {
      case "QUERY_FAILED": {
        const kind = error.sqlstate ? SQLSTATE_CLASSES[error.sqlstate.slice(0, 2)] : undefined;
        const where = `${error.sqlstate ? ` (SQLSTATE ${error.sqlstate})` : ""}${error.position === undefined ? "" : ` (position ${error.position})`}`;
        return { code: error.code, message: `the database refused the statement${kind ? `: ${kind}` : ""}${where}` };
      }
      case "QUERY_TIMEOUT":
        return { code: error.code, message: `the statement ran past its time limit${/ \(statements may run for \d+ ms\)$/.exec(error.message)?.[0] ?? ""}` };
      case "QUERY_CANCELED":
        return { code: error.code, message: "the statement was canceled on the database" };
      case "READ_ONLY":
        return { code: error.code, message: "the statement reads as a read, so it ran in a read-only transaction, and it tried to write" };
      case "SEVERAL_STATEMENTS":
        return { code: error.code, message: "the text holds more than one statement" };
      case "DATABASE_UNREACHABLE":
        return { code: error.code, message: "the database could not be reached, or the connection to it was lost" };
      case "ROLE_NOT_SUPPORTED":
        return { code: error.code, message: "the query explorer does not run with a superuser role: use a link without admin access" };
      case "ROLE_CHECK_FAILED":
        return { code: error.code, message: "the link's database role could not be checked" };
      // The worker's own words (postgres.ts), with nothing of the database in them.
      case "RESULT_TOO_LARGE":
      case "WORKER_BUSY":
        return { code: error.code, message: error.message };
      default:
        return { code: error.code, message: "the statement failed" };
    }
  }
  if (error instanceof CommandError || error instanceof PlatformError) return { code: error.code, message: error.message };
  return { code: "WORKER", message: "the worker failed while running the statement" };
}

/** The error's own text, for the worker's log only. */
const rawText = (error: unknown): string => (error as Error)?.message ?? String(error);

export interface StatementOptions {
  platform: Platform;
  database: Database;
  resolveConnection: ResolveConnection;
  /** What the creator is asked for (permissions.ts). */
  permissions: LinkPermissions;
  log?: (text: string) => void;
  /** How long a claim settles before it is read back (CLAIM_SETTLE_MS); the tests use 0. */
  claimSettleMs?: number;
  /** The waits before each new try of the final report (REPORT_RETRY_MS); the tests use zeros. */
  reportRetryMs?: readonly number[];
}

export function createStatementHandler({ platform, database, resolveConnection, permissions, log = (text: string) => console.error(text), claimSettleMs = CLAIM_SETTLE_MS, reportRetryMs = REPORT_RETRY_MS }: StatementOptions): StatementHandler {
  // In this process, an action id is taken before the first await: a second delivery while the
  // first is being checked finds it taken. Released when the action is left alone, kept once it ran.
  const claimed = new Set<string>();
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, claimSettleMs));
  return async (payload) => {
    const actionId = typeof payload.id === "string" ? payload.id : "";
    const linkId = String(record(payload.link)?.id ?? "");
    if (!ID.test(actionId) || !ID.test(linkId)) return { action_id: actionId, status: "ignored", message: "the action or link id is missing or malformed" };
    if (claimed.has(actionId)) return { action_id: actionId, status: "ignored", message: `action ${actionId} was already taken by this worker` };
    claimed.add(actionId);

    let verified: Verified;
    try {
      verified = await verify(platform, linkId, actionId);
    } catch (error) {
      const { code, message: text } = failure(error);
      log(`[sql-browser] run-statement ${actionId} not run: ${code}: ${rawText(error)}`);
      // Refusals any run would make the same way: reported without a claim.
      if (code === "KIND_MISMATCH" || code === "BAD_REQUEST" || code === "STATEMENT_ACCESS_DENIED") {
        await platform.updateLinkAction(linkId, actionId, { status: "failed", results: { error: { code, message: text } }, messages: [message("error", `${code}: ${text}`)] });
        return { action_id: actionId, status: "failed", message: text };
      }
      // Not provably this worker's action to run: leave it alone, for a later notification to find.
      claimed.delete(actionId);
      return { action_id: actionId, status: "ignored", message: `${code}: ${text}` };
    }

    let won: boolean;
    try {
      won = await claim(platform, linkId, actionId, verified.kind, settle);
    } catch (error) {
      log(`[sql-browser] run-statement ${actionId} not claimed: ${rawText(error)}`);
      claimed.delete(actionId);
      return { action_id: actionId, status: "ignored", message: `action ${actionId} could not be claimed` };
    }
    if (!won) return { action_id: actionId, status: "ignored", message: `action ${actionId} was taken by another run` };

    const secrets: string[] = [];
    let report: LinkActionReport;
    try {
      // Before anything touches the database. Checked after the claim, so only the run that holds
      // the action reports on it (a failed check here must not overwrite another run's result).
      await checkPermissions(platform, permissions, linkId, verified);
      const connection = await resolveConnection(verified.link);
      secrets.push(connection.password);
      const result = await database.query(connection, verified.sql, STATEMENT_RESULT_ROWS, verified.runAs);
      // What the statement did, never what it returned: the rows would be readable by anyone who can read the link's actions.
      const { command, rows_affected: rowsAffected = null, row_count: rowCount, truncated, elapsed_ms: elapsedMs } = result;
      report = {
        status: "success",
        results: { command, rows_affected: rowsAffected, row_count: rowCount, truncated, elapsed_ms: elapsedMs },
        messages: [message("info", `${command ?? "statement"} committed${rowsAffected === null ? "" : `: ${rowsAffected} row(s) affected`}`)],
      };
    } catch (error) {
      const { code, message: text } = failure(error);
      // Never the database's own words here: they can quote values from the statement or the table.
      log(`[sql-browser] run-statement ${actionId} failed: ${logText(error, secrets)}`);
      report = { status: "failed", results: { error: { code, message: redact(text, secrets) } }, messages: [message("error", `${code}: ${redact(text, secrets)}`)] };
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await platform.updateLinkAction(linkId, actionId, report);
        break;
      } catch (error) {
        const wait = reportRetryMs[attempt];
        if (wait === undefined) {
          log(`[sql-browser] run-statement ${actionId} ${report.status} but not reported after ${attempt + 1} tries: ${logText(error, secrets)}`);
          return { action_id: actionId, status: report.status as "success" | "failed", message: `the statement ${report.status === "success" ? "ran" : "failed"}, but the action could not be updated` };
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
    log(`[sql-browser] run-statement ${actionId} ${report.status}`);
    return { action_id: actionId, status: report.status as "success" | "failed", message: report.messages?.[0]?.message ?? "" };
  };
}
