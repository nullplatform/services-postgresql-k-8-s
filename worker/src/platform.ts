/**
 * The little the worker reads from and writes to nullplatform: the link action it was notified of
 * (read, then reported on; an ephemeral one's execution read back, never written), the link and its action specifications, whether the user who created the
 * action holds a permission on the link, and, for the `postgres-db` resolver, the link's service and
 * its specification. Reads use the agent's API key (NP_API_KEY, injected at spawn), so the worker can
 * only ever see its own organization — that is the tenancy check.
 */
export class PlatformError extends Error {
  constructor(message: string, readonly status = 502, readonly code = "PLATFORM") {
    super(message);
    this.name = "PlatformError";
  }
}

export interface Service {
  id: string;
  slug?: string;
  status?: string;
  specification_id?: string;
  entity_nrn?: string;
  attributes?: Record<string, unknown>;
}

/** A service link: the database the SQL browser opens is the one this link gives access to (see connection.ts). */
export interface Link {
  id: string | number;
  status?: string;
  service_id?: string | number;
  specification_id?: string;
  entity_nrn?: string;
  attributes?: Record<string, unknown>;
}

/** A link's custom action as service-api serializes it (`GET /link/{id}/action/{id}`). */
export interface LinkAction {
  id: string;
  /** The link the action belongs to: service-api reads an action by its id alone, the link in the path only authorizes. */
  link_id?: string;
  status?: string;
  specification_id?: string;
  parameters?: Record<string, unknown> | null;
  results?: Record<string, unknown> | null;
  /**
   * The user who created the action: service-api records the creating token's user, but a create
   * body that carries `created_by` replaces it (ActionController.create spreads the body after it).
   */
  created_by?: string | null;
  /** `durable` (notified and reported on) or `ephemeral` (a permission run through executions); absent on a service-api that predates it. */
  execution_mode?: string;
}

/**
 * One run of an ephemeral link action as service-api records it
 * (`GET /link/{id}/action/{id}/execution/{id}`): never its parameters or its answer.
 */
export interface LinkActionExecution {
  id: string;
  action_id?: string;
  executed_by?: string | null;
  status?: string;
  /** sha256 (hex) of the canonical JSON of the parameters the execution was started with (digest.ts). */
  parameters_digest?: string | null;
}

/**
 * What a worker reports on a link action (`PATCH /link/{id}/action/{id}`); `results` is merged into
 * what is stored (lodash `merge`, main-service-api ActionInstanceService.update), so a key once set is
 * never removed by a later report.
 */
export interface LinkActionReport {
  status?: "in_progress" | "success" | "failed";
  results?: Record<string, unknown>;
  messages?: Array<{ level: "info" | "error"; message: string; timestamp: number }>;
}

export interface Specification {
  id: string;
  slug?: string;
  name?: string;
}

export interface Platform {
  getService(id: string): Promise<Service>;
  getSpecification(id: string): Promise<Specification>;
  /** Reads a link, including its secret attributes unless `secrets` is false. Never cached. */
  getLink(id: string, options?: { secrets?: boolean }): Promise<Link>;
  /** Whether a user holds a platform action at an NRN (`GET /authz?nrn=&action=&user_id=`). Never cached. */
  isActionGranted(userId: string, action: string, nrn: string): Promise<boolean>;
  /** A link action, never cached: it decides whether the request is genuine. */
  getLinkAction(linkId: string, actionId: string): Promise<LinkAction>;
  /** The action specifications of a link specification (cached like a specification). */
  listLinkActionSpecifications(linkSpecificationId: string): Promise<Specification[]>;
  /** An execution of an ephemeral link action, never cached: it decides whether a synchronous delivery is genuine. */
  getLinkActionExecution(linkId: string, actionId: string, executionId: string): Promise<LinkActionExecution>;
  /** Reports status, results and messages of a link action. */
  updateLinkAction(linkId: string, actionId: string, report: LinkActionReport): Promise<void>;
}

interface Options {
  apiUrl?: string;
  apiKey?: string;
  /** Query string that makes `GET /link/{id}` return secret attributes. */
  linkSecretsQuery?: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  specificationTtlMs?: number;
  now?: () => number;
}

export const DEFAULT_LINK_SECRETS_QUERY = "include_secret_attributes=true";

export function createPlatform({ apiUrl = "https://api.nullplatform.com", apiKey, linkSecretsQuery = DEFAULT_LINK_SECRETS_QUERY, fetchImpl = fetch, cacheTtlMs = 60_000, specificationTtlMs = 3_600_000, now = Date.now }: Options): Platform {
  const base = apiUrl.replace(/\/$/, "");
  let session: { token: string; expiresAt: number } | null = null;
  const cache = new Map<string, { value: unknown; expiresAt: number }>();

  async function token(): Promise<string> {
    if (!apiKey) throw new PlatformError("NP_API_KEY is not set on this worker; the agent injects it at spawn", 500, "NO_CREDENTIALS");
    if (session && session.expiresAt > now() + 60_000) return session.token;
    const response = await fetchImpl(`${base}/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ apikey: apiKey }) });
    if (!response.ok) throw new PlatformError(`token exchange failed: HTTP ${response.status}`);
    const body = (await response.json()) as { access_token?: string; token?: string; expires_in?: number };
    const value = body.access_token ?? body.token;
    if (!value) throw new PlatformError("token exchange returned no access token");
    session = { token: value, expiresAt: now() + Number(body.expires_in ?? 3600) * 1000 };
    return value;
  }

  async function get<T>(path: string, ttlMs: number): Promise<T> {
    const cached = cache.get(path);
    if (cached && cached.expiresAt > now()) return cached.value as T;
    const response = await fetchImpl(`${base}${path}`, { headers: { authorization: `Bearer ${await token()}`, accept: "application/json" } });
    if (response.status === 404) throw new PlatformError(`${path} not found`, 404, "NOT_FOUND");
    if (response.status === 403) throw new PlatformError(`${path} is not visible to this worker`, 403, "FORBIDDEN");
    if (!response.ok) throw new PlatformError(`${path} answered HTTP ${response.status}`);
    const value = (await response.json()) as T;
    cache.set(path, { value, expiresAt: now() + ttlMs });
    return value;
  }

  /** A read that is never cached: it decides whether this request is genuine. */
  async function fresh<T>(path: string): Promise<T> {
    const response = await fetchImpl(`${base}${path}`, { headers: { authorization: `Bearer ${await token()}`, accept: "application/json" } });
    if (response.status === 404) throw new PlatformError(`${path} not found`, 404, "NOT_FOUND");
    if (response.status === 403) throw new PlatformError(`${path} is not visible to this worker`, 403, "FORBIDDEN");
    if (!response.ok) throw new PlatformError(`${path} answered HTTP ${response.status}`);
    return (await response.json()) as T;
  }

  /**
   * A link read: never cached (its secrets must not outlive the request), 404 is LINK_NOT_FOUND.
   * `secrets: false` leaves the secrets query out, so the services API masks secret attributes.
   */
  async function getLink(id: string, { secrets = true }: { secrets?: boolean } = {}): Promise<Link> {
    const path = `/link/${encodeURIComponent(id)}`;
    const query = secrets ? linkSecretsQuery.replace(/^\?/, "") : "";
    const response = await fetchImpl(`${base}${path}${query ? `?${query}` : ""}`, { headers: { authorization: `Bearer ${await token()}`, accept: "application/json" } });
    if (response.status === 404) throw new PlatformError(`link ${id} not found`, 404, "LINK_NOT_FOUND");
    if (response.status === 403) throw new PlatformError(`link ${id} is not visible to this worker${secrets ? " (its API key may lack service:link:read-secrets)" : ""}`, 403, "FORBIDDEN");
    if (!response.ok) throw new PlatformError(`${path} answered HTTP ${response.status}`);
    return (await response.json()) as Link;
  }

  async function patch(path: string, body: unknown): Promise<void> {
    const response = await fetchImpl(`${base}${path}`, { method: "PATCH", headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
    if (response.status === 403) throw new PlatformError(`${path} may not be updated by this worker`, 403, "FORBIDDEN");
    if (!response.ok) throw new PlatformError(`PATCH ${path} answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }

  const linkActionPath = (linkId: string, actionId: string) => `/link/${encodeURIComponent(linkId)}/action/${encodeURIComponent(actionId)}`;

  return {
    getLinkAction: (linkId, actionId) => fresh<LinkAction>(linkActionPath(linkId, actionId)),
    listLinkActionSpecifications: async (id) => (await get<{ results?: Specification[] }>(`/link_specification/${encodeURIComponent(id)}/action_specification?limit=100`, specificationTtlMs)).results ?? [],
    getLinkActionExecution: (linkId, actionId, executionId) => fresh<LinkActionExecution>(`${linkActionPath(linkId, actionId)}/execution/${encodeURIComponent(executionId)}`),
    updateLinkAction: (linkId, actionId, report) => patch(linkActionPath(linkId, actionId), report),
    getService: (id) => get<Service>(`/service/${encodeURIComponent(id)}`, cacheTtlMs),
    getSpecification: (id) => get<Specification>(`/service_specification/${encodeURIComponent(id)}`, specificationTtlMs),
    getLink,
    // authz answers `{ granted }` with a 200 either way; only an explicit true is a yes.
    isActionGranted: async (userId, action, nrn) =>
      (await fresh<{ granted?: unknown }>(`/authz?nrn=${encodeURIComponent(nrn)}&action=${encodeURIComponent(action)}&user_id=${encodeURIComponent(userId)}`)).granted === true,
  };
}
