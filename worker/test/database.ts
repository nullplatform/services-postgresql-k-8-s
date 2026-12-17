/**
 * The local database, for the integration tests: the two URLs of dev/.env (or of the
 * environment), and whether the database answers. When it does not, the integration suites are
 * skipped and say why (in CI, where the workflow starts it, they fail); `dev/setup.sh` starts it.
 */
import { describe, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { type DatabaseConnection, DEV_DATABASE_URL, parseDatabaseUrl } from "../src/connection";

export const ADMIN_DATABASE_URL = "SQL_BROWSER_TEST_ADMIN_DATABASE_URL";

const envFile = join(import.meta.dir, "../dev/.env");
const fromFile: Record<string, string> = existsSync(envFile)
  ? Object.fromEntries(
      readFileSync(envFile, "utf8")
        .split("\n")
        .filter((line) => /^[A-Z_]+=/.test(line))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    )
  : {};
const urlOf = (name: string): string | undefined => process.env[name] || fromFile[name];

export interface TestDatabase {
  /** The development URL itself, for the tests that start the worker's process. */
  url: string;
  /** `browser_ro`: connect, usage, select. What the dev resolver connects as. */
  readOnly: DatabaseConnection;
  /** The superuser: every privilege, so only the read-only transaction stands between a statement and a write. */
  admin: DatabaseConnection;
}

async function probe(): Promise<TestDatabase | string> {
  const url = urlOf(DEV_DATABASE_URL);
  const adminUrl = urlOf(ADMIN_DATABASE_URL);
  if (!url || !adminUrl) return `${DEV_DATABASE_URL} and ${ADMIN_DATABASE_URL} are not set and dev/.env does not exist (run dev/setup.sh)`;
  const found: TestDatabase = { url, readOnly: parseDatabaseUrl(url), admin: parseDatabaseUrl(adminUrl, ADMIN_DATABASE_URL) };
  for (const connection of [found.readOnly, found.admin]) {
    const client = new pg.Client({ ...connection, connectionTimeoutMillis: 2000 });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query("SELECT 1");
    } catch (error) {
      return `the database at ${connection.host}:${connection.port} does not answer as ${connection.user} (${(error as Error).message}); run dev/setup.sh`;
    } finally {
      await client.end();
    }
  }
  return found;
}

const probed = await probe();
export const unreachable: string | undefined = typeof probed === "string" ? probed : undefined;
/** Only read inside `integration` suites: they do not run without it. */
export const db = probed as TestDatabase;

/**
 * A suite that needs the database: skipped, with the reason on stderr, when it is not there. In CI
 * (`CI` set), where the workflow starts the database, a missing one fails the suite instead.
 */
export function integration(name: string, suite: () => void): void {
  if (unreachable && process.env.CI) {
    describe(name, () => test("reaches the database", () => { throw new Error(unreachable); }));
    return;
  }
  if (unreachable) console.warn(`[integration] SKIPPED "${name}": ${unreachable}`);
  describe.skipIf(Boolean(unreachable))(name, suite);
}

/** One statement as the superuser, outside the worker: how a test looks at what a request left behind. */
export async function asAdmin<Row extends unknown[] = unknown[]>(sql: string, values: unknown[] = []): Promise<Row[]> {
  const client = new pg.Client(db.admin);
  await client.connect();
  try {
    return (await client.query<Row>({ text: sql, values, rowMode: "array" })).rows;
  } finally {
    await client.end();
  }
}
