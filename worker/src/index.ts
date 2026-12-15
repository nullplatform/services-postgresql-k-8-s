/**
 * The SQL browser's worker. The controlplane agent spawns it and hands it commands over gRPC (or
 * execs it with one document); it answers the link actions of the query explorer (`run-query`,
 * `describe-database`, `run-statement`; the reads also as ephemeral actions) and nothing else (see
 * plugin.ts). Nothing is exposed inbound.
 */
import { main } from "@nullplatform/plugin";
import { ConnectionConfigError, configuredResolver } from "./connection";
import { createEphemeralReadHandler } from "./ephemeral";
import { createPlatform } from "./platform";
import { createWorker } from "./plugin";
import { DEFAULT_CONNECT_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS, createPostgres } from "./postgres";
import { createReadActionHandler } from "./readAction";
import { createStatementHandler } from "./statement";

const env = process.env;

// Without a way to tell which database a link opens there is nothing this worker can answer: it
// says so and does not start, whatever it was started for.
const platform = createPlatform({ apiUrl: env.NP_API_URL, apiKey: env.NP_API_KEY });
let resolver: ReturnType<typeof configuredResolver>;
try {
  resolver = configuredResolver(env, platform);
} catch (error) {
  if (!(error instanceof ConnectionConfigError)) throw error;
  console.error(`[sql-browser] refusing to start: ${error.message}`);
  process.exit(1);
}
if (resolver.name === "dev") console.error("[sql-browser] WARNING: development connection resolver (SQL_BROWSER_DEV_DATABASE_URL): every link opens that one database. Never in a customer organization.");

const database = createPostgres({
  statementTimeoutMs: Number(env.SQL_BROWSER_STATEMENT_TIMEOUT_MS ?? DEFAULT_STATEMENT_TIMEOUT_MS),
  connectTimeoutMs: Number(env.SQL_BROWSER_CONNECT_TIMEOUT_MS ?? DEFAULT_CONNECT_TIMEOUT_MS),
});
const worker = createWorker({
  package: { name: env.NP_PACKAGE_NAME ?? "sql-browser", version: env.NP_PACKAGE_VERSION ?? "0.0.0" },
  read: createReadActionHandler({ platform, database, resolveConnection: resolver.resolve }),
  statement: createStatementHandler({ platform, database, resolveConnection: resolver.resolve }),
  ephemeral: createEphemeralReadHandler({ platform, database, resolveConnection: resolver.resolve }),
});

await main(worker);
