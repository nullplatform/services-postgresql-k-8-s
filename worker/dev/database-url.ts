/**
 * DEVELOPMENT ONLY: the URL of the local database the development resolver opens, from the
 * environment or from dev/.env (written by dev/setup.sh). The value holds a password: it is
 * handed to the worker and never printed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DEV_DATABASE_URL = "SQL_BROWSER_DEV_DATABASE_URL";

/** The worker's folder: where src/ and dev/ live. */
export const root = join(import.meta.dir, "..");

/** The link action specifications the service publishes, next to the `database-user` link specification. */
export const actionsDir = join(root, "../postgres-db/specs/links/database-user/actions");

/** The URL, or undefined when it is neither in the environment nor in dev/.env. */
export function devDatabaseUrl(): string | undefined {
  const envFile = join(root, "dev/.env");
  return (
    process.env[DEV_DATABASE_URL] ||
    (existsSync(envFile)
      ? readFileSync(envFile, "utf8")
          .split("\n")
          .find((line) => line.startsWith(`${DEV_DATABASE_URL}=`))
          ?.slice(DEV_DATABASE_URL.length + 1)
      : undefined)
  );
}
