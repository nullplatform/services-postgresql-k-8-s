/** What the worker's log may say about an error, the same for every handler. */
import { PlatformError } from "./platform";
import { QueryError, redact } from "./postgres";
import { CommandError } from "./protocol";

/** The error's code, or WORKER for one this worker did not raise. */
export const codeOf = (error: unknown): string => (error instanceof CommandError || error instanceof PlatformError || error instanceof QueryError ? error.code : "WORKER");

/**
 * What the worker's log may say about an error: the code, a QueryError's SQLSTATE and position (never
 * its message, which is the database's and can quote values), and the worker's own text for the rest.
 */
export function logText(error: unknown, secrets: string[]): string {
  if (error instanceof QueryError) return `${error.code}${error.sqlstate ? ` (SQLSTATE ${error.sqlstate})` : ""}${error.position === undefined ? "" : ` (position ${error.position})`}`;
  return `${codeOf(error)}: ${redact((error as Error)?.message ?? String(error), secrets)}`;
}
