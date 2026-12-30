/**
 * The query explorer's reads as link actions of the database's link: `describe-database` and
 * `run-query`. The plugin creates one (`POST /link/{id}/action`) with its parameters and a
 * `reply_key`; service-api notifies the agent, whose channel routes it here. The notification is
 * the action's context (`{ id, action: "service:action:create", specification: { id, slug }, link:
 * { id, ... }, parameters, ... }`), and only WHICH action it names (`id`, `link.id`) is taken from
 * it: the action, its specification and its parameters are read back from service-api
 * (readAction.ts). The parameters' rules are here, as the action specifications declare them
 * (postgres-db/specs/links/database-user/actions/*.json.tpl).
 *
 * A specification that declares `"annotations": { "execution": "sync", "persist_result": false, … }` is
 * run through `POST /link/{id}/action/{id}/execute` and answered in that call (syncAction.ts). Its
 * parameters are the same without `reply_key`: the key comes with the execute call, as its
 * `execution_input`.
 *
 * `describe-health` is the health check of the same database (health.ts). It is synchronous only: the
 * other two may also be durable actions, this one never is.
 */
import { HEALTH_SCOPES, type HealthScope } from "./health";

/** The read actions of the link: one per operation of the explorer that reads. */
export const READ_ACTIONS = ["describe-database", "run-query"] as const;
export type ReadActionSlug = (typeof READ_ACTIONS)[number];

/** The health check's action. */
export const HEALTH_ACTION = "describe-health";
/** What the execute route answers: the reads, and the health check, which has no durable form. */
export const SYNC_READ_ACTIONS = [...READ_ACTIONS, HEALTH_ACTION] as const;
export type SyncReadActionSlug = (typeof SYNC_READ_ACTIONS)[number];

/** A reply key: an X25519 public key (32 bytes) in base64url without padding (seal.ts). */
export const REPLY_KEY = /^[A-Za-z0-9_-]{43}$/;

/** The longest statement `run-query` takes, in characters. */
export const SQL_MAX = 20_000;
/** How many rows `run-query` answers with when the action names no `limit`, and the most it may name. */
export const DEFAULT_LIMIT = 200;
export const LIMIT_MAX = 1000;

/** A refusal the caller can act on; `status` follows HTTP semantics for the plugin's messages. */
export class CommandError extends Error {
  constructor(message: string, readonly status: number, readonly code = "BAD_REQUEST") {
    super(message);
    this.name = "CommandError";
  }
}

/** The parameters each read action declares; anything else is refused, as the schemas do. */
export const READ_PARAMETERS: Record<ReadActionSlug, string[]> = {
  "describe-database": ["reply_key"],
  "run-query": ["sql", "limit", "reply_key"],
};

/** The parameters each sync read declares: no `reply_key`, which comes with the execute call (syncAction.ts). */
export const SYNC_READ_PARAMETERS: Record<SyncReadActionSlug, string[]> = {
  "describe-database": [],
  "run-query": ["sql", "limit"],
  "describe-health": ["scope"],
};

/** What a read runs with: the statement and the row limit of run-query, nothing for describe-database. */
export interface QueryParameters {
  /** run-query only: the one statement to run, exactly as the caller wrote it. */
  sql?: string;
  /** run-query only: how many rows the answer holds at most. */
  limit?: number;
}

/** What a sync read runs with. */
export interface SyncReadParameters extends QueryParameters {
  /** describe-health only: everything, or only who blocks whom. */
  scope?: HealthScope;
}

/** A durable read action's parameters, as service-api stored them and the worker accepts them. */
export interface ReadParameters extends QueryParameters {
  /** The public key the result is sealed to (seal.ts): base64url, no padding, of 32 bytes. */
  replyKey: string;
}

const isRecord = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/** The parameters as an object holding only the fields declared; absent parameters are none. */
function declaredFields(raw: unknown, declared: string[]): Record<string, unknown> {
  const parameters = raw === undefined || raw === null ? {} : raw;
  if (!isRecord(parameters)) throw new CommandError("the action's parameters must be an object", 400);
  const extra = Object.keys(parameters).filter((field) => !declared.includes(field));
  if (extra.length) throw new CommandError(`unexpected parameter(s): ${extra.join(", ")}`, 400);
  return parameters;
}

function queryParameters(slug: ReadActionSlug, parameters: Record<string, unknown>): QueryParameters {
  const parsed: QueryParameters = {};
  if (slug === "run-query") {
    const sql = parameters.sql;
    if (typeof sql !== "string" || !sql.trim() || sql.length > SQL_MAX) throw new CommandError(`sql is required (one statement, up to ${SQL_MAX} characters)`, 400);
    // As written: the database reports an error's position in this exact text.
    parsed.sql = sql;
    const limit = parameters.limit === undefined || parameters.limit === null ? DEFAULT_LIMIT : parameters.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) throw new CommandError(`limit must be an integer between 1 and ${LIMIT_MAX}`, 400);
    parsed.limit = limit;
  }
  return parsed;
}

/**
 * The parameters of a durable read action, checked field by field as its specification declares
 * them, `reply_key` included. The messages never quote a value: the statement is the caller's, and
 * a refusal is kept on the action.
 */
export function parseReadParameters(slug: ReadActionSlug, raw: unknown): ReadParameters {
  const parameters = declaredFields(raw, READ_PARAMETERS[slug]);
  const replyKey = parameters.reply_key;
  if (typeof replyKey !== "string" || !REPLY_KEY.test(replyKey)) throw new CommandError("reply_key is required (the 43-character base64url public key the result is sealed to)", 400);
  return { replyKey, ...queryParameters(slug, parameters) };
}

/**
 * The parameters of a sync read action, checked as its specification declares them. They
 * hold no reply key: one is refused like any other field the specification does not declare.
 */
export function parseSyncReadParameters(slug: SyncReadActionSlug, raw: unknown): SyncReadParameters {
  const parameters = declaredFields(raw, SYNC_READ_PARAMETERS[slug]);
  if (slug !== HEALTH_ACTION) return queryParameters(slug, parameters);
  const scope = HEALTH_SCOPES.find((known) => known === parameters.scope);
  if (!scope) throw new CommandError(`scope is required (${HEALTH_SCOPES.join(" or ")})`, 400);
  return { scope };
}

/** The most `timeout_ms` service-api accepts on a sync specification: the limit of one synchronous call. */
export const SYNC_TIMEOUT_MAX_MS = 22_000;
/** How long service-api waits for the answer when a sync specification names no `timeout_ms`. */
export const SYNC_TIMEOUT_DEFAULT_MS = 15_000;

const annotationsOf = (specification: { annotations?: unknown } | undefined) => (isRecord(specification?.annotations) ? specification.annotations : {});

/** Whether an action specification declares `annotations.execution: "sync"`: its actions run only through the execute call, never from a notification. */
export function isSyncSpecification(specification: { annotations?: unknown } | undefined): boolean {
  return annotationsOf(specification).execution === "sync";
}

/** Whether it is one the execute route answers (syncAction.ts): sync, and its result not persisted. */
export function isSyncReadSpecification(specification: { annotations?: unknown } | undefined): boolean {
  return isSyncSpecification(specification) && annotationsOf(specification).persist_result === false;
}

/** How long service-api waits for a sync action's answer: its `annotations.timeout_ms`, never more than the most it accepts, or service-api's default. */
export function syncTimeoutMs(specification: { annotations?: unknown } | undefined): number {
  const value = annotationsOf(specification).timeout_ms;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? Math.min(value, SYNC_TIMEOUT_MAX_MS) : SYNC_TIMEOUT_DEFAULT_MS;
}
