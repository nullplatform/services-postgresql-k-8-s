/**
 * The query explorer's reads as link actions of the database's link: `describe-database` and
 * `run-query`. Their specifications are ephemeral (ephemeral.ts): the plugin creates one with its
 * parameters alone and runs it with a `reply_key` per execution. A durable one (created before the
 * specifications were switched) carries the `reply_key` among its parameters; service-api notifies
 * the agent, whose channel routes it here. The notification is
 * the action's context (`{ id, action: "service:action:create", specification: { id, slug }, link:
 * { id, ... }, parameters, ... }`), and only WHICH action it names (`id`, `link.id`) is taken from
 * it: the action, its specification and its parameters are read back from service-api
 * (readAction.ts). The parameters' rules are here, as the action specifications declare them
 * (postgres-db/specs/links/database-user/actions/*.json.tpl).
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

/** A read action's parameters, as service-api stored them and the worker accepts them. */
export interface ReadParameters {
  /** The public key the result is sealed to (seal.ts): base64url, no padding, of 32 bytes. */
  replyKey: string;
  /** run-query only: the one statement to run, exactly as the caller wrote it. */
  sql?: string;
  /** run-query only: how many rows the answer holds at most. */
  limit?: number;
}

const isRecord = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);

/**
 * The reads whose specifications declare `execution: { mode: "ephemeral" }` (ephemeral.ts): creating
 * one only asks for the permission, and each run is a synchronous execution whose sealed answer goes
 * back in the same call and is never stored. Their parameters carry no `reply_key`: it comes with
 * each execution. `run-statement` stays durable.
 */
export const EPHEMERAL_READ_ACTIONS: readonly ReadActionSlug[] = READ_ACTIONS;

/** The parameters of an ephemeral read: the action's fields without `reply_key`. */
export function ephemeralReadParameters(slug: ReadActionSlug): string[] {
  return READ_PARAMETERS[slug].filter((field) => field !== "reply_key");
}

/** An ephemeral execution's own inputs: the reply key it carries beside the action's parameters. */
export interface ExecutionInputs {
  replyKey: unknown;
}

/**
 * The parameters of a read action, checked field by field as its specification declares them. The
 * messages never quote a value: the statement is the caller's, and a refusal is kept on the action.
 * A durable action's come from the action as service-api returns it; an ephemeral execution's
 * (`execution` given) from the delivery, once their digest matched the execution service-api
 * recorded, with the reply key taken from the execution and never from the parameters.
 */
export function parseReadParameters(slug: ReadActionSlug, raw: unknown, execution?: ExecutionInputs): ReadParameters {
  const parameters = raw === undefined || raw === null ? {} : raw;
  if (!isRecord(parameters)) throw new CommandError("the action's parameters must be an object", 400);
  const fields = execution ? ephemeralReadParameters(slug) : READ_PARAMETERS[slug];
  const extra = Object.keys(parameters).filter((field) => !fields.includes(field));
  if (extra.length) throw new CommandError(`unexpected parameter(s): ${extra.join(", ")}`, 400);
  const replyKey = execution ? execution.replyKey : parameters.reply_key;
  if (typeof replyKey !== "string" || !REPLY_KEY.test(replyKey)) throw new CommandError("reply_key is required (the 43-character base64url public key the result is sealed to)", 400);
  const parsed: ReadParameters = { replyKey };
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
