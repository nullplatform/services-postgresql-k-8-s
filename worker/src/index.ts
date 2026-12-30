/**
 * The services/postgresql-k8s image's worker. The controlplane agent spawns the image and hands it
 * every command over gRPC (or execs it with one document); the query explorer's link actions
 * (`describe-database`, `run-query`, `run-statement`; the reads as synchronous actions) and the health
 * check (`describe-health`) are run
 * here, and everything else runs the postgres-db bash entrypoint as worker-bridge does (see
 * plugin.ts). Nothing is exposed inbound.
 *
 * Only a worker given a connection resolver (SQL_BROWSER_RESOLVER, or SQL_BROWSER_DEV_DATABASE_URL in
 * development) runs the query explorer's actions; any other leaves them alone, without a request. A
 * worker with a resolver runs only those: it leaves every other command alone, and never runs bash.
 */
import { main } from "@nullplatform/plugin";
import { type Mirror, bridgeConfigOf } from "./bridge";
import { ConnectionConfigError, configuredResolver } from "./connection";
import { createHealthDatabase } from "./healthDatabase";
import { HealthConfigError, type HealthSettings, configuredHealth } from "./healthSettings";
import { createPlatform } from "./platform";
import { createWorker, leaveAlone, leaveSyncAlone } from "./plugin";
import { DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_MAX_CONCURRENT, DEFAULT_ROW_MAX_BYTES, DEFAULT_STATEMENT_TIMEOUT_MS, createPostgres } from "./postgres";
import { type ReadActionHandler, createReadActionHandler } from "./readAction";
import { type StatementHandler, createStatementHandler } from "./statement";
import { type SyncActionHandler, createSyncActionHandler } from "./syncAction";

// bash runs with the environment the worker started with, as worker-bridge's does.
const startEnv = { ...process.env };
const env = process.env;

const list = (value: string | undefined, fallback: string) =>
  (value ?? fallback)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

// Serving the agent's gRPC protocol, the bash streams are mirrored as the bridge does; answering an
// exec'd document (a local run), stdout is the answer, so both go to stderr.
const serving = env.NP_AGENT_PLUGIN?.trim() === "np-agent-v1" || Boolean(env.NP_GRPC_LISTEN?.trim());
const stderrOnly: Mirror = { stdout: (text) => void process.stderr.write(text), stderr: (text) => void process.stderr.write(text) };

// A resolver setting this worker cannot use stops it here, before it takes a command. No setting at
// all is not an error: this worker is then not the query explorer's.
const platform = createPlatform({ apiUrl: env.NP_API_URL, apiKey: env.NP_API_KEY });
let resolver: ReturnType<typeof configuredResolver>;
let healthSettings: HealthSettings | undefined;
try {
  resolver = configuredResolver(env, platform);
  if (resolver) healthSettings = configuredHealth(env);
} catch (error) {
  if (!(error instanceof ConnectionConfigError) && !(error instanceof HealthConfigError)) throw error;
  console.error(`[sql-browser] refusing to start: ${error.message}`);
  process.exit(1);
}

let read: ReadActionHandler = leaveAlone;
let statement: StatementHandler = leaveAlone;
let sync: SyncActionHandler = leaveSyncAlone;
if (resolver) {
  if (resolver.name === "dev") console.error("[sql-browser] WARNING: development connection resolver (SQL_BROWSER_DEV_DATABASE_URL): every link opens that one database. Never in a customer organization.");
  const database = createPostgres({
    statementTimeoutMs: Number(env.SQL_BROWSER_STATEMENT_TIMEOUT_MS ?? DEFAULT_STATEMENT_TIMEOUT_MS),
    connectTimeoutMs: Number(env.SQL_BROWSER_CONNECT_TIMEOUT_MS ?? DEFAULT_CONNECT_TIMEOUT_MS),
    rowMaxBytes: Number(env.SQL_BROWSER_ROW_MAX_BYTES ?? DEFAULT_ROW_MAX_BYTES),
    maxConcurrent: Number(env.SQL_BROWSER_MAX_CONCURRENT_REQUESTS ?? DEFAULT_MAX_CONCURRENT),
  });
  read = createReadActionHandler({ platform, database, resolveConnection: resolver.resolve });
  statement = createStatementHandler({ platform, database, resolveConnection: resolver.resolve });
  const { enabled, permission, limits } = healthSettings!;
  const health = enabled ? { database: createHealthDatabase(limits), permission } : undefined;
  sync = createSyncActionHandler({ platform, database, resolveConnection: resolver.resolve, health });
}

const worker = createWorker({
  package: { name: env.NP_PACKAGE_NAME ?? "worker", version: env.NP_PACKAGE_VERSION ?? "0.0.0" },
  sources: list(env.NP_AGENT_SOURCES, "service,telemetry"),
  commandTypes: list(env.NP_COMMAND_TYPES, "scope,service,action"),
  read,
  statement,
  sync,
  queryExplorer: resolver !== undefined,
  bridge: { ...bridgeConfigOf(startEnv), ...(serving ? {} : { mirror: stderrOnly }) },
});

await main(worker);
