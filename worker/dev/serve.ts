/**
 * DEVELOPMENT ONLY: a local stand-in for nullplatform's API, so the query explorer plugin's real
 * backend runs real SQL through the real worker with no organization involved.
 *
 *   bun dev/serve.ts                              # http://127.0.0.1:55441
 *   SQL_BROWSER_DEV_API_PORT=55450 bun dev/serve.ts
 *
 * It stands on both sides of the worker, as the platform does:
 *
 *   plugin ── GET /link, GET /link/{id}, GET /application/{id},
 *             GET /link_specification/{id}/action_specification,
 *             POST /link/{id}/action, GET /link/{id}/action/{id},
 *             POST /link/{id}/action/{id}/execute, GET /link/{id}/action/{id}/execution[/{id}] ──▶ this server
 *   this server ── a durable action's notification, or an ephemeral one's execution (answered in the
 *             same call), over the agent's gRPC protocol ──▶ the worker
 *   worker ── POST /token, GET /link/{id}, GET /link_specification/{id}/action_specification,
 *             GET and PATCH /link/{id}/action/{id}, GET /link/{id}/action/{id}/execution/{id},
 *             GET /authz ──▶ this server (then the database of dev/.env)
 *
 * The worker is src/index.ts as the agent starts it: one process for the life of this server
 * (the SDK's `startPluginProcess`), with the development resolver, so every link opens the local
 * database. Nothing of the worker is skipped: it reads each action back from this server, claims
 * it, asks /authz, and reports on it with PATCH; the read actions' results arrive sealed to the
 * plugin's reply key, as they would from service-api.
 *
 * The action specifications are the service's (actionsDir, *.json.tpl), as they are registered on the link
 * specification. "services" below is main-service-api as read on 2026-12-01 (checkout d152906).
 *
 * NOT established from code, and marked `UNVERIFIED` below:
 * - what core-entities answers for an application the caller cannot read, and `GET /authz`;
 * - the body of an auth or core-entities error;
 * - the notification's exact fields (the SDK's link-action fixture is the model: id, action, slug,
 *   status, parameters, specification, link, service, user);
 * - approvals: every action is created `pending` and delivered at once (no `pending_create`).
 *
 * Ephemeral actions (a specification with `execution.mode: "ephemeral"`: the two reads) follow
 * main-service-api's feat/ephemeral-link-actions (8168c66, not merged): created `pending` with no
 * notification; `POST …/execute { reply_key }` by the creator records a `running` execution, delivers
 * it to the worker synchronously and answers `{ execution, result }` with the worker's answer, which
 * is stored nowhere. Not modeled: approvals, parameter redaction for other readers, timeouts.
 */
import Ajv, { type ValidateFunction } from "ajv";
import { type Spawn, startPluginProcess } from "@nullplatform/plugin/testing";
import { randomUUID } from "node:crypto";
import { parametersDigest } from "../src/digest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { actionsDir, DEV_DATABASE_URL, devDatabaseUrl, root } from "./database-url";

const databaseUrl = devDatabaseUrl();
if (!databaseUrl) {
  console.error(`${DEV_DATABASE_URL} is not set and dev/.env does not exist: run dev/setup.sh`);
  process.exit(2);
}
const PORT_VARIABLE = "SQL_BROWSER_DEV_API_PORT";
const port = Number(process.env[PORT_VARIABLE] ?? 55441);
if (!Number.isInteger(port) || port <= 0) {
  console.error(`${PORT_VARIABLE} is not a port: ${process.env[PORT_VARIABLE]}`);
  process.exit(2);
}

// ---- the organization this server pretends to be ------------------------------------------------

const NAMESPACE_NRN = "organization=1:account=2:namespace=3";
const applicationNrn = (id: string) => `${NAMESPACE_NRN}:application=${id}`;
/** The one user every plugin call is made as (service-api records it as the action's `created_by`). */
const USER_ID = "7";
/** The service the links belong to: the id the plugin harness puts in its context (apps/harness, `SERVICE_ID` of the plugin's demo). */
const SERVICE_ID = "svc-shop-db";
/** The links' specification (`database-user` of postgres-db), which holds the three actions. */
const LINK_SPECIFICATION_ID = "5a872c9a-9a16-4a6d-a000-d0e7404a15aa";

/** `access`: whether the user reads the application and may create actions on its links. */
const APPLICATIONS: Record<string, { name: string; access: boolean }> = {
  "42": { name: "checkout-api", access: true },
  "57": { name: "reporting-jobs", access: true },
  "99": { name: "invoices-api", access: false },
};
/** Where the user holds each services permission the worker asks for: at the NRN and everything under it. */
const GRANTS: Record<string, string[]> = {
  "service:link:read": [applicationNrn("42")],
  // run-statement asks for both; only checkout-db's application lets the user write.
  "service:link:write": [applicationNrn("42")],
};

interface Link {
  id: string;
  name: string;
  slug: string;
  status: string;
  service_id: string;
  specification_id: string;
  entity_nrn: string;
  dimensions: Record<string, string>;
  attributes: Record<string, unknown>;
  selectors: Record<string, unknown>;
}
const link = (id: string, name: string, status: string, entityNrn: string, dimensions: Record<string, string> = {}): Link => ({
  id,
  name,
  slug: name,
  status,
  service_id: SERVICE_ID,
  specification_id: LINK_SPECIFICATION_ID,
  entity_nrn: entityNrn,
  dimensions,
  // The development resolver reads nothing from a link: its user and password stay in dev/.env.
  attributes: {},
  selectors: {},
});
/** Fields per services `linkSchema.js` (read): one link per state the explorer tells apart. */
const LINKS: Link[] = [
  // Queryable: active, on an application the user reaches, with `service:link:read`.
  link("0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c01", "checkout-db", "active", applicationNrn("42")),
  // Not active: service-api refuses its actions ("Only active links can execute custom actions").
  link("0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c02", "billing-db", "creating", applicationNrn("42")),
  // On a scope of another application the user reaches, without `service:link:read`: the worker refuses (LINK_ACCESS_DENIED).
  link("0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c03", "reporting-read", "active", `${applicationNrn("57")}:scope=9`, { environment: "production" }),
  // On an application the user does not reach: service-api refuses to create its actions (403).
  link("0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c04", "invoices-db", "active", applicationNrn("99")),
];

const under = (nrn: string, ancestor: string) => nrn === ancestor || nrn.startsWith(`${ancestor}:`);
/** Whether the user holds `service:action:create`/`read` at `nrn`: only inside an application they reach. */
const actionAccess = (nrn: string) => Object.entries(APPLICATIONS).some(([id, application]) => application.access && under(nrn, applicationNrn(id)));

// ---- the link's action specifications, as the service declares them -----------------------------

interface ActionSpecification {
  id: string;
  name: string;
  slug: string;
  type: string;
  parallelize: boolean;
  retryable: boolean;
  /** Absent: durable. `ephemeral`: a permission, run through executions. */
  execution?: { mode: string; timeout_ms?: number };
  parameters: { schema: object };
  results: { schema: object };
}
const ajv = new Ajv({ strict: false });
/** One fixed id per slug, so the plugin's cache of slug -> id survives a restart of this server. */
const SPEC_IDS: Record<string, string> = {
  "describe-database": "9d1c5e60-0000-4000-8000-00000000d001",
  "run-query": "9d1c5e60-0000-4000-8000-00000000d002",
  "run-statement": "9d1c5e60-0000-4000-8000-00000000d003",
};
const SPECIFICATIONS: ActionSpecification[] = readdirSync(actionsDir)
  .filter((file) => file.endsWith(".json.tpl"))
  .map((file) => JSON.parse(readFileSync(join(actionsDir, file), "utf8")) as Omit<ActionSpecification, "id">)
  .map((spec) => ({ ...spec, id: SPEC_IDS[spec.slug] ?? randomUUID() }));
const validators = new Map<string, { parameters: ValidateFunction; results: ValidateFunction }>(
  SPECIFICATIONS.map((spec) => [spec.id, { parameters: ajv.compile(spec.parameters.schema), results: ajv.compile(spec.results.schema) }]),
);

// ---- the actions ------------------------------------------------------------------------------------

/** An action as services `actionSchema.js` (read) serializes it, the fields the explorer and the worker read. */
interface Action {
  id: string;
  name: string;
  slug: string;
  status: "pending" | "in_progress" | "success" | "failed" | "cancelled";
  type: string;
  specification_id: string;
  link_id: string;
  parameters: Record<string, unknown>;
  results: Record<string, unknown>;
  messages: unknown[];
  created_by: string;
  managed: boolean;
  execution_mode: "durable" | "ephemeral";
  created_at: string;
  updated_at: string;
}
const actions = new Map<string, Action>();

/** One run of an ephemeral action, as service-api's `action_executions` row: never its parameters or its answer. */
interface Execution {
  id: string;
  action_id: string;
  executed_by: string;
  status: "running" | "success" | "failed";
  error_code: string | null;
  notification_id: string | null;
  parameters_digest: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  created_at: string;
  updated_at: string;
}
const executions = new Map<string, Execution>();
const EXECUTIONS_KEPT = 2000;
const ACTIONS_KEPT = 500;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** lodash `merge` as services `ActionInstanceService.update` applies it to results: objects deep, the rest replaced. */
function merge(into: Record<string, unknown>, from: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(from)) into[key] = isObject(value) && isObject(into[key]) ? merge(into[key] as Record<string, unknown>, value) : structuredClone(value);
  return into;
}

// ---- the worker ------------------------------------------------------------------------------------

const API_KEY = `dev-key-${randomUUID()}`;
const ACCESS_TOKEN = `dev-token-${randomUUID()}`;
/**
 * What the worker runs with: PATH, its own settings when this process has them (SQL_BROWSER_*, as
 * SQL_BROWSER_STATEMENT_TIMEOUT_MS), the database, and this server as its platform. Nothing else
 * of this process's environment reaches it.
 */
const WORKER_ENV: Record<string, string> = {
  ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[0].startsWith("SQL_BROWSER_") && entry[0] !== PORT_VARIABLE && entry[1] !== undefined)),
  [DEV_DATABASE_URL]: databaseUrl,
  NP_API_URL: `http://127.0.0.1:${port}`,
  NP_API_KEY: API_KEY,
};

const spawn: Spawn = (command, options) => {
  // The SDK lays WORKER_ENV over this process's environment; the worker gets only WORKER_ENV, PATH
  // and what the SDK added for the agent's protocol.
  const env = Object.fromEntries(Object.entries(options.env).filter(([name, value]) => name === "PATH" || name in WORKER_ENV || process.env[name] !== value));
  // Piped: the SDK reads the handshake from its stdout and copies both streams to this process's.
  const child = Bun.spawn(command, { cwd: options.cwd, env, stdout: "pipe", stderr: "pipe" });
  void child.exited.then((code) => {
    console.error(`[stand-in] the worker exited (${code}); stopping`);
    process.exit(1);
  });
  return child;
};

/**
 * What service-api's notification carries for a link action, inside the document the agent
 * delivers. UNVERIFIED beyond the SDK's link-action fixture; the worker reads only `id`,
 * `specification.slug` and `link.id` from it, and everything else back from this server.
 */
function notificationOf(action: Action, target: Link, spec: ActionSpecification) {
  return {
    notification: {
      id: action.id,
      action: "service:action:create",
      name: action.name,
      slug: action.slug,
      status: action.status,
      type: action.type,
      parameters: action.parameters,
      results: action.results,
      specification: { id: spec.id, slug: spec.slug },
      link: { id: target.id, slug: target.slug, specification: { id: LINK_SPECIFICATION_ID, slug: "database-user" } },
      service: { id: SERVICE_ID, specification: { slug: "postgres-db" } },
      user: { id: Number(USER_ID) },
      entity_nrn: target.entity_nrn,
    },
  };
}

// ---- HTTP ------------------------------------------------------------------------------------------

/** The plugin harness, on whichever local port it runs. */
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const cors = (request: Request): Record<string, string> => {
  const origin = request.headers.get("origin");
  return origin && LOCAL_ORIGIN.test(origin) ? { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET, POST", vary: "origin" } : {};
};

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, readonly error: string, message: string) {
    super(message);
  }
}
/** services `src/error/*.js` (`@fastify/error`): code, status and message, in fastify's error body. */
const servicesError = {
  validation: (message: string) => new HttpError(400, "FST_ERR_VALIDATION", "Bad Request", message),
  authorization: () => new HttpError(403, "FST_ERR_AUTHORIZATION", "Forbidden", "Authorization error, insufficient permissions to access the requested resource"),
  notFound: (what: string) => new HttpError(404, "FST_ERR_NOT_FOUND", "Not Found", `${what} not found`),
};
/** UNVERIFIED: the body of an error of the core-entities and auth APIs; only its status is relied on. */
const platformError = (status: number, error: string, message: string) => new HttpError(status, `HTTP_${status}`, error, message);

/** The worker's calls carry the token this server gave it for its API key. */
const isWorker = (request: Request) => request.headers.get("authorization") === `Bearer ${ACCESS_TOKEN}`;
function requireWorker(request: Request): void {
  if (!isWorker(request)) throw platformError(401, "Unauthorized", "a bearer token from POST /token is required");
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => undefined);
  if (!isObject(body)) throw servicesError.validation("body must be object");
  return body;
}

function linkOf(id: string): Link {
  const found = LINKS.find((candidate) => candidate.id === id);
  if (!found) throw servicesError.notFound(`link ${id}`);
  return found;
}

/** The plugin reads what it may: the worker reads everything (its API key holds the organization). */
function readableLink(request: Request, id: string): Link {
  const found = linkOf(id);
  if (!isWorker(request) && !actionAccess(found.entity_nrn)) throw servicesError.authorization();
  return found;
}

/**
 * services `POST /link/:linkId/action` (routes/link.js, ActionController.create,
 * ActionInstanceService.create): authorize `service:action:create` at the link's NRN, the
 * specification must be one of the link specification's, the parameters must match its schema, a
 * custom action needs an active link, and one that does not parallelize waits for the last to end.
 * The action is stored `pending`, answered, and its notification goes to the worker.
 */
async function createAction(worker: Awaited<ReturnType<typeof startPluginProcess>>, linkId: string, body: Record<string, unknown>): Promise<Response> {
  const target = linkOf(linkId);
  if (!actionAccess(target.entity_nrn)) throw servicesError.authorization();
  const spec = SPECIFICATIONS.find((candidate) => candidate.id === body.specification_id);
  if (!spec) throw servicesError.notFound(`action specification ${String(body.specification_id)}`);
  const parameters = body.parameters ?? {};
  const validate = validators.get(spec.id)!.parameters;
  if (!isObject(parameters) || !validate(parameters)) throw servicesError.validation(`body/parameters ${ajv.errorsText(validate.errors, { dataVar: "" })}`);
  if (target.status !== "active") throw servicesError.validation("Only active links can execute custom actions");
  const executionMode = spec.execution?.mode === "ephemeral" ? "ephemeral" : "durable";
  if (!spec.parallelize && executionMode === "durable") {
    const open = [...actions.values()].find((candidate) => candidate.link_id === target.id && candidate.specification_id === spec.id && !["success", "failed", "cancelled"].includes(candidate.status));
    if (open) throw servicesError.validation(`There is already an action with status "${open.status}" for specification ${spec.id} and type ${spec.type}`);
  }
  const now = new Date().toISOString();
  const action: Action = { id: randomUUID(), name: spec.name, slug: spec.slug, status: "pending", type: spec.type, specification_id: spec.id, link_id: target.id, parameters, results: {}, messages: [], created_by: USER_ID, managed: false, execution_mode: executionMode, created_at: now, updated_at: now };
  actions.set(action.id, action);
  if (actions.size > ACTIONS_KEPT) actions.delete(actions.keys().next().value as string);
  // An ephemeral action is the permission: nobody is notified; the plugin runs it with POST …/execute.
  if (executionMode === "ephemeral") return Response.json(action);

  const started = Date.now();
  // Delivered after the answer, as service-api's notification is: the plugin polls the action.
  void worker.execute(notificationOf(action, target, spec)).then(
    (response) => console.error(`[stand-in] ${spec.slug} ${action.id}: the worker answered (${response.result?.success ? "ok" : "failed"}) in ${Date.now() - started} ms; the action is ${actions.get(action.id)?.status}`),
    (error: unknown) => console.error(`[stand-in] ${spec.slug} ${action.id}: not delivered (${error instanceof Error ? error.message : String(error)})`),
  );
  return Response.json(action);
}

const REPLY_KEY = /^[A-Za-z0-9_-]{43}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** services' EphemeralActionError: `{ statusCode, code, error, message }`, with the closed execution once there is one. */
const ephemeralError = (status: number, code: string, message: string, execution?: Execution) =>
  Response.json({ statusCode: status, code, error: status === 400 ? "Bad Request" : status === 403 ? "Forbidden" : status === 409 ? "Conflict" : "Bad Gateway", message, ...(execution ? { execution } : {}) }, { status });

/**
 * services `POST /link/:linkId/action/:id/execute` (EphemeralActionService.execute): the creator of an
 * ephemeral action that still holds, one running execution at a time; the execution is recorded
 * `running`, delivered to the worker synchronously, closed with the worker's outcome, and the worker's
 * answer handed back here and nowhere else.
 */
async function executeAction(worker: Awaited<ReturnType<typeof startPluginProcess>>, linkId: string, actionId: string, body: Record<string, unknown>): Promise<Response> {
  const target = linkOf(linkId);
  if (!actionAccess(target.entity_nrn)) throw servicesError.authorization();
  if (typeof body.reply_key !== "string" || !REPLY_KEY.test(body.reply_key)) throw servicesError.validation('body/reply_key must match pattern "^[A-Za-z0-9_-]{43}$"');
  const action = actionOf(linkId, actionId);
  if (action.execution_mode !== "ephemeral") return ephemeralError(400, "ACTION_NOT_EPHEMERAL", `Action ${actionId} is not ephemeral`);
  if (action.created_by !== USER_ID) return ephemeralError(403, "NOT_ACTION_CREATOR", "Only the creator of an ephemeral action can execute it");
  if (action.status === "cancelled") return ephemeralError(409, "PERMISSION_REVOKED", `Action ${actionId} was cancelled`);
  if (target.status !== "active" && target.status !== "updating") return ephemeralError(409, "LINK_NOT_ACTIVE", `Link ${linkId} is ${target.status}`);
  if ([...executions.values()].some((candidate) => candidate.action_id === actionId && candidate.status === "running")) return ephemeralError(409, "EXECUTION_IN_PROGRESS", `Action ${actionId} is already running`);
  const spec = SPECIFICATIONS.find((candidate) => candidate.id === action.specification_id)!;

  const started = new Date();
  const execution: Execution = { id: randomUUID(), action_id: actionId, executed_by: USER_ID, status: "running", error_code: null, notification_id: null, parameters_digest: parametersDigest(action.parameters), started_at: started.toISOString(), finished_at: null, duration_ms: null, created_at: started.toISOString(), updated_at: started.toISOString() };
  executions.set(execution.id, execution);
  if (executions.size > EXECUTIONS_KEPT) executions.delete(executions.keys().next().value as string);
  const close = (status: Execution["status"], errorCode: string | null) => {
    const finished = new Date();
    Object.assign(execution, { status, error_code: errorCode, finished_at: finished.toISOString(), duration_ms: finished.getTime() - started.getTime(), updated_at: finished.toISOString() });
  };
  const delivery = {
    notification: {
      action: "service:action:execute",
      id: action.id,
      name: action.name,
      slug: action.slug,
      type: action.type,
      specification: { id: spec.id, slug: spec.slug },
      link: { id: target.id, entity_nrn: target.entity_nrn, specification: { id: LINK_SPECIFICATION_ID, slug: "database-user" }, dimensions: target.dimensions },
      service: { id: SERVICE_ID, specification: { slug: "postgres-db" }, dimensions: {} },
      parameters: action.parameters,
      created_by: action.created_by,
      entity_nrn: target.entity_nrn,
      execution: { id: execution.id, executed_by: execution.executed_by, reply_key: body.reply_key, timeout_ms: spec.execution?.timeout_ms ?? 15000 },
    },
  };
  let result: unknown;
  try {
    const response = await worker.execute(delivery);
    const stdout = (response.result?.data as { stdout?: unknown } | undefined)?.stdout;
    result = response.result?.success && typeof stdout === "string" ? JSON.parse(stdout) : undefined;
  } catch (error) {
    console.error(`[stand-in] ${spec.slug} ${action.id}: execution ${execution.id} not delivered (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isObject(result) || typeof result.ok !== "boolean") {
    close("failed", "AGENT_ERROR");
    return ephemeralError(502, "EXECUTION_DISPATCH_FAILED", "The worker did not answer the execution", execution);
  }
  close(result.ok ? "success" : "failed", result.ok ? null : typeof result.code === "string" && ERROR_CODE.test(result.code) ? result.code : "WORKER_FAILED");
  console.error(`[stand-in] ${spec.slug} ${action.id}: execution ${execution.id} ${execution.status}${execution.error_code ? ` (${execution.error_code})` : ""} in ${execution.duration_ms} ms`);
  return Response.json({ execution, result });
}

function executionsOf(actionId: string): Execution[] {
  return [...executions.values()].filter((candidate) => candidate.action_id === actionId).reverse();
}

function actionOf(linkId: string, actionId: string): Action {
  const action = actions.get(actionId);
  if (!action || action.link_id !== linkId) throw servicesError.notFound(`action ${actionId}`);
  return action;
}

/** services `PATCH /link/:linkId/action/:id` (ActionInstanceService.update): status replaced, results merged, messages appended. */
function updateAction(action: Action, body: Record<string, unknown>): Response {
  if (body.status !== undefined) action.status = body.status as Action["status"];
  if (isObject(body.results)) action.results = merge(action.results, body.results);
  if (Array.isArray(body.messages)) action.messages.push(...body.messages);
  // Not what services does for a custom action (it checks a results schema only for a managed one
  // at success); here every report is checked, so a worker that reports outside its schema shows.
  const results = validators.get(action.specification_id)!.results;
  if (!results(action.results)) console.error(`[stand-in] ${action.slug} ${action.id}: results outside the action's schema: ${ajv.errorsText(results.errors)}`);
  action.updated_at = new Date().toISOString();
  return Response.json(action);
}

async function route(worker: Awaited<ReturnType<typeof startPluginProcess>>, request: Request): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  const is = (method: string, pattern: RegExp) => (request.method === method ? pattern.exec(pathname) : null);
  let match: RegExpExecArray | null;

  // ---- asked by the plugin ----
  if (is("GET", /^\/link$/)) {
    // services `linkSchema.js` (list): `{ paging, results }`.
    const offset = Number(searchParams.get("offset") ?? 0);
    const limit = Number(searchParams.get("limit") ?? 30);
    const rows = LINKS.filter((candidate) => candidate.service_id === searchParams.get("service_id"));
    return Response.json({ paging: { offset, limit }, results: rows.slice(offset, offset + limit) });
  }
  if ((match = is("GET", /^\/application\/(\d+)$/))) {
    const application = APPLICATIONS[match[1]!];
    // UNVERIFIED: what core-entities answers for an application the caller cannot read; the plugin only needs it to fail.
    if (!application?.access) throw platformError(403, "Forbidden", `application ${match[1]} is not accessible`);
    return Response.json({ id: Number(match[1]), name: application.name, slug: application.name, status: "active", nrn: applicationNrn(match[1]!) });
  }
  if ((match = is("POST", /^\/link\/([^/]+)\/action$/))) return createAction(worker, decodeURIComponent(match[1]!), await bodyOf(request));
  if ((match = is("POST", /^\/link\/([^/]+)\/action\/([^/]+)\/execute$/))) return executeAction(worker, decodeURIComponent(match[1]!), decodeURIComponent(match[2]!), await bodyOf(request));

  // ---- asked by both ----
  if ((match = is("GET", /^\/link_specification\/([^/]+)\/action_specification$/))) {
    if (decodeURIComponent(match[1]!) !== LINK_SPECIFICATION_ID) return Response.json({ paging: { offset: 0, limit: 100 }, results: [] });
    return Response.json({ paging: { offset: 0, limit: 100 }, results: SPECIFICATIONS });
  }
  if ((match = is("GET", /^\/link\/([^/]+)$/))) return Response.json(readableLink(request, decodeURIComponent(match[1]!)));
  if ((match = is("GET", /^\/link\/([^/]+)\/action\/([^/]+)$/))) {
    const linkId = decodeURIComponent(match[1]!);
    readableLink(request, linkId);
    return Response.json(actionOf(linkId, decodeURIComponent(match[2]!)));
  }

  if ((match = is("GET", /^\/link\/([^/]+)\/action\/([^/]+)\/execution$/))) {
    const linkId = decodeURIComponent(match[1]!);
    readableLink(request, linkId);
    const rows = executionsOf(actionOf(linkId, decodeURIComponent(match[2]!)).id);
    const offset = Number(searchParams.get("offset") ?? 0);
    const limit = Number(searchParams.get("limit") ?? 30);
    return Response.json({ paging: { offset, limit, total: rows.length }, results: rows.slice(offset, offset + limit) });
  }
  if ((match = is("GET", /^\/link\/([^/]+)\/action\/([^/]+)\/execution\/([^/]+)$/))) {
    const linkId = decodeURIComponent(match[1]!);
    readableLink(request, linkId);
    const action = actionOf(linkId, decodeURIComponent(match[2]!));
    const execution = executions.get(decodeURIComponent(match[3]!));
    if (!execution || execution.action_id !== action.id) throw servicesError.notFound(`execution ${match[3]}`);
    return Response.json(execution);
  }

  // ---- asked by the worker ----
  if (is("POST", /^\/token$/)) {
    if ((await bodyOf(request)).apikey !== API_KEY) throw platformError(401, "Unauthorized", "unknown API key");
    return Response.json({ access_token: ACCESS_TOKEN, expires_in: 3600 });
  }
  if ((match = is("PATCH", /^\/link\/([^/]+)\/action\/([^/]+)$/))) {
    requireWorker(request);
    return updateAction(actionOf(decodeURIComponent(match[1]!), decodeURIComponent(match[2]!)), await bodyOf(request));
  }
  if (is("GET", /^\/authz$/)) {
    requireWorker(request);
    // UNVERIFIED beyond the worker's own client (src/platform.ts): `{ granted }`, with a 200 either way.
    const nrn = searchParams.get("nrn") ?? "";
    const grants = GRANTS[searchParams.get("action") ?? ""] ?? [];
    return Response.json({ granted: searchParams.get("user_id") === USER_ID && grants.some((grant) => under(nrn, grant)) });
  }
  throw platformError(404, "Not Found", `the stand-in platform has no ${request.method} ${pathname}`);
}

const worker = await startPluginProcess(join(root, "src/index.ts"), { cwd: root, env: WORKER_ENV }, spawn);

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const headers = cors(request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    let response: Response;
    try {
      response = await route(worker, request);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      response = Response.json({ statusCode: error.status, code: error.code, error: error.error, message: error.message }, { status: error.status });
    }
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    // Paths only: an action's parameters (the SQL) and results never reach this log.
    console.error(`[stand-in] ${request.method} ${new URL(request.url).pathname} ${response.status}`);
    return response;
  },
});

const stop = () => {
  worker.stop();
  void server.stop(true);
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
console.error(`[stand-in] nullplatform's API for the query explorer on http://127.0.0.1:${server.port} (service ${SERVICE_ID}, ${LINKS.length} links, actions ${SPECIFICATIONS.map((spec) => spec.slug).join(", ")}); the worker opens the database of dev/.env`);
