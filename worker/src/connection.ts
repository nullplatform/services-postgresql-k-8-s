/**
 * The seam between a verified link and the database it gives access to. The handler knows only
 * `resolveConnection(link)`. Two resolvers exist:
 *
 * - `postgres-db` (SQL_BROWSER_RESOLVER=postgres-db): links of the in-cluster PostgreSQL service
 *   (specification `postgres-db` or `np-postgres-db`). The link holds its own database user; the service holds where
 *   the database is.
 * - the development one (SQL_BROWSER_DEV_DATABASE_URL), which ignores the link and answers with
 *   that one database.
 *
 * The RDS and Aurora services keep the same data under other names and need TLS: they get their
 * own resolver here, and a value of SQL_BROWSER_RESOLVER, when they are supported.
 */
import { PlatformError, type Link, type Platform } from "./platform";
import { CommandError } from "./protocol";

/** Where and as whom to connect. `password` is never logged and never returned. */
export interface DatabaseConnection {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  /** TLS with the server's certificate verified against the runtime's trust store; false is plain TCP. */
  ssl: boolean;
}

/** The connection of the database behind a link the handler has already verified. */
export type ResolveConnection = (link: Link) => Promise<DatabaseConnection>;

/** A resolver cannot be built from the worker's settings: the worker does not start. */
export class ConnectionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionConfigError";
  }
}

export const DEV_DATABASE_URL = "SQL_BROWSER_DEV_DATABASE_URL";

/** `sslmode` values the development URL may carry; anything else is refused instead of guessed at. */
const SSL_MODES: Record<string, boolean> = { disable: false, "verify-full": true };

/**
 * The connection a `postgresql://user:password@host[:port]/database[?sslmode=disable|verify-full]`
 * URL names. Every part but the port (5432) and `sslmode` (disable) is required. An invalid URL
 * is refused without quoting it: it holds a password.
 */
export function parseDatabaseUrl(value: string, name = DEV_DATABASE_URL): DatabaseConnection {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConnectionConfigError(`${name} is not a URL (expected postgresql://user:password@host:port/database)`);
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw new ConnectionConfigError(`${name} must be a postgresql:// URL`);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (!url.hostname || !database || database.includes("/") || !user || !password) throw new ConnectionConfigError(`${name} must name a host, a database, a user and a password`);
  const parameters = [...url.searchParams.keys()];
  const unknown = parameters.filter((parameter) => parameter !== "sslmode");
  if (unknown.length) throw new ConnectionConfigError(`${name} has parameter(s) this worker does not read: ${unknown.join(", ")}`);
  const sslmode = url.searchParams.get("sslmode") ?? "disable";
  if (!(sslmode in SSL_MODES)) throw new ConnectionConfigError(`${name} has sslmode=${sslmode}; this worker takes ${Object.keys(SSL_MODES).join(" or ")}`);
  return { host: url.hostname, port: url.port ? Number(url.port) : 5432, database, user, password, ssl: SSL_MODES[sslmode]! };
}

/**
 * DEVELOPMENT ONLY: every link resolves to the one database the worker was started with, whatever
 * the link is. The link is still verified by the handler (it exists, it belongs to the application,
 * the user may read it, it is active) but it does not choose the database.
 */
export function createDevResolver(databaseUrl: string): ResolveConnection {
  const connection = parseDatabaseUrl(databaseUrl);
  return async () => ({ ...connection });
}

export const RESOLVER = "SQL_BROWSER_RESOLVER";
/** The resolver for links of the in-cluster PostgreSQL service. */
export const POSTGRES_DB_RESOLVER = "postgres-db";
/**
 * The service specifications whose links the `postgres-db` resolver opens: the copies an organization
 * registered from this repository (`postgres-db`) and the published package, whose specification slug
 * is the package slug `np-postgres-db`.
 */
export const POSTGRES_DB_SPECIFICATIONS: readonly string[] = ["postgres-db", "np-postgres-db"];

/** What a resolver reads from nullplatform. */
export type ResolverPlatform = Pick<Platform, "getLink" | "getService" | "getSpecification">;

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

/**
 * Links of the in-cluster PostgreSQL service. What each side writes after it provisions
 * (services-postgresql-k-8-s, postgres-db/scripts/k8s): the service's attributes hold `hostname`
 * (the Kubernetes Service's cluster IP), `port` and `dbname` (write_service_outputs); the link's
 * hold `username` and the secret `password` of the database user made for that link
 * (write_link_outputs). The chart sets up no TLS, so the connection is plain TCP inside the cluster.
 *
 * The link arrives verified and without secrets; the secret read happens here, last, once the
 * service is known to be a PostgreSQL one.
 */
export function createPostgresDbResolver(platform: ResolverPlatform): ResolveConnection {
  return async (link) => {
    const linkId = String(link.id);
    if (link.service_id === undefined || link.service_id === null) throw new CommandError(`link ${linkId} names no service`, 409, "LINK_NOT_READY");
    const service = await platform.getService(String(link.service_id));
    const specification = service.specification_id ? await platform.getSpecification(service.specification_id) : undefined;
    if (!POSTGRES_DB_SPECIFICATIONS.includes(String(specification?.slug ?? ""))) {
      throw new CommandError(`link ${linkId} belongs to a ${specification?.slug ?? "unknown"} service; this worker opens ${POSTGRES_DB_SPECIFICATIONS.join(" or ")} databases`, 422, "SERVICE_NOT_SUPPORTED");
    }
    const { hostname, port, dbname } = service.attributes ?? {};
    const host = text(hostname);
    const database = text(dbname);
    if (!host || !database || typeof port !== "number" || !Number.isInteger(port)) throw new CommandError(`the service of link ${linkId} has no database address yet`, 409, "LINK_NOT_READY");

    const { username, password } = (await platform.getLink(linkId)).attributes ?? {};
    const user = text(username);
    if (!user) throw new CommandError(`link ${linkId} has no database user yet`, 409, "LINK_NOT_READY");
    // The services API masks a secret attribute as null when the read did not include it: that is
    // the worker's key lacking the permission, not a pending link.
    if (password === null) throw new PlatformError(`link ${linkId} came back with its password masked; the agent's API key needs the permission to read link secrets`, 500, "PLATFORM");
    const secret = text(password);
    if (!secret) throw new CommandError(`link ${linkId} has no database password`, 409, "LINK_NOT_READY");
    return { host, port, database, user, password: secret, ssl: false };
  };
}

/**
 * The resolver the worker's environment configures, and its name for the startup log. Exactly one
 * of SQL_BROWSER_RESOLVER and SQL_BROWSER_DEV_DATABASE_URL must be set; with neither, or both, the
 * worker refuses to start.
 */
export function configuredResolver(env: Record<string, string | undefined>, platform: ResolverPlatform): { name: string; resolve: ResolveConnection } {
  const devUrl = env[DEV_DATABASE_URL];
  const named = env[RESOLVER];
  if (devUrl && named) throw new ConnectionConfigError(`${RESOLVER} and ${DEV_DATABASE_URL} are both set: this worker takes one of them`);
  if (devUrl) return { name: "dev", resolve: createDevResolver(devUrl) };
  if (named === POSTGRES_DB_RESOLVER) return { name: named, resolve: createPostgresDbResolver(platform) };
  if (named) throw new ConnectionConfigError(`${RESOLVER}=${named} is not a resolver this worker has (it has ${POSTGRES_DB_RESOLVER})`);
  throw new ConnectionConfigError(
    `no connection resolver is configured: this worker cannot tell which database a link opens. Set ${RESOLVER}=${POSTGRES_DB_RESOLVER} (the connection is read from the link and its service), or ${DEV_DATABASE_URL} (development only: every link then opens that one database).`,
  );
}
