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
 * A specification that declares `"annotations": { "execution": "ephemeral", "timeout_ms": … }` is run
 * once through `POST /link/{id}/action/{id}/execute` and answered in that call (ephemeral.ts). Its
 * parameters are the same without `reply_key`: the key comes with the execute call, and service-api
 * binds it to the action then.
 */
/** The read actions of the link: one per operation of the explorer that reads. */
export const READ_ACTIONS = ["describe-database", "run-query"] as const;
export type ReadActionSlug = (typeof READ_ACTIONS)[number];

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

/** The parameters each ephemeral read declares: no `reply_key`, which comes with the execute call (ephemeral.ts). */
export const EPHEMERAL_READ_PARAMETERS: Record<ReadActionSlug, string[]> = {
  "describe-database": [],
  "run-query": ["sql", "limit"],
};

/** What a read runs with: the statement and the row limit of run-query, nothing for describe-database. */
export interface QueryParameters {
  /** run-query only: the one statement to run, exactly as the caller wrote it. */
  sql?: string;
  /** run-query only: how many rows the answer holds at most. */
  limit?: number;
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
 * The parameters of an ephemeral read action, checked as its specification declares them. They
 * hold no reply key: one is refused like any other field the specification does not declare.
 */
export function parseEphemeralReadParameters(slug: ReadActionSlug, raw: unknown): QueryParameters {
  return queryParameters(slug, declaredFields(raw, EPHEMERAL_READ_PARAMETERS[slug]));
}

/** The annotation value of a specification whose actions run through the execute call (ephemeral.ts). */
export const EPHEMERAL = "ephemeral";
/** The most `timeout_ms` service-api accepts on an ephemeral specification. */
export const EPHEMERAL_TIMEOUT_MAX_MS = 25_000;
/** How long service-api waits for the answer when an ephemeral specification names no `timeout_ms`. */
export const EPHEMERAL_TIMEOUT_DEFAULT_MS = 15_000;

const annotationsOf = (specification: { annotations?: unknown } | undefined) => (isRecord(specification?.annotations) ? specification.annotations : {});

/** Whether an action specification declares `annotations.execution: "ephemeral"`. */
export function isEphemeral(specification: { annotations?: unknown } | undefined): boolean {
  return annotationsOf(specification).execution === EPHEMERAL;
}

/** How long service-api waits for an ephemeral action's answer: its `annotations.timeout_ms`, never more than the most it accepts, or service-api's default. */
export function ephemeralTimeoutMs(specification: { annotations?: unknown } | undefined): number {
  const value = annotationsOf(specification).timeout_ms;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? Math.min(value, EPHEMERAL_TIMEOUT_MAX_MS) : EPHEMERAL_TIMEOUT_DEFAULT_MS;
}
