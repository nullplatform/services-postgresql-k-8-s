/**
 * The connection the health check (health.ts) reads through. Apart from the query explorer's
 * (postgres.ts), because it opens on a database that may already be in trouble:
 *
 *   - one check at a time per database, a few at once in all, and none waits for its turn: the next one
 *     is refused (WORKER_BUSY) before its action is claimed, so it can be executed again;
 *   - so many checks per database and UTC day (DAILY_LIMIT_REACHED), counted by this process;
 *   - one attempt to connect. A server with no connection left is its own answer (TOO_MANY_CONNECTIONS);
 *   - short `statement_timeout` and `lock_timeout`, no parallel workers, no JIT, READ ONLY, always rolled
 *     back; once the budget is spent no new section starts;
 *   - when the caller has no time left the statement in flight is CANCELLED, and then the connection
 *     dropped. Dropping alone leaves the server running it until it next writes to the socket. From
 *     PostgreSQL 14 the server also looks by itself for a client that is gone
 *     (`client_connection_check_interval`), which covers a worker that was killed.
 *
 * Nothing of the database is logged: only the codes of what failed.
 */
import net from "node:net";
import pg from "pg";
import type { DatabaseConnection } from "./connection";
import { type HealthAnswer, type HealthQuery, type HealthScope, type Unavailable, readHealth } from "./health";
import { DEFAULT_HEALTH_LIMITS, type HealthLimits, checkHealthLimits } from "./healthSettings";
import { QueryError, type RequestOptions, checkRole, connectReason } from "./postgres";

/** How long opening the connection may take. */
export const HEALTH_CONNECT_TIMEOUT_MS = 3_000;
/** The most a check may take when its caller sets no time. */
export const HEALTH_DEADLINE_MS = 20_000;
/** How long a cancelled statement gets to end before it is cancelled again, and how many times before the connection is dropped. */
const CANCEL_WAIT_MS = 300;
const CANCEL_TRIES = 3;
/** How often the server looks for a client that is gone, while it runs a statement. */
const CLIENT_CHECK_MS = 1_000;
const DAY_MS = 86_400_000;

export const HEALTH_APPLICATION_NAME = "np-db-health";

const QUERY_CANCELED = "57014";
const LOCK_NOT_AVAILABLE = "55P03";
const INSUFFICIENT_PRIVILEGE = "42501";
const TOO_MANY_CONNECTIONS = "53300";
/** `admin_shutdown`, `crash_shutdown`, `cannot_connect_now`: the session is over. */
const SESSION_ENDED = "57P";

export interface HealthRequest extends RequestOptions {
  /** Told once how the check went, for the log: sections, reasons and milliseconds. */
  note?: (text: string) => void;
  /** Aborted when the caller is gone before its time is: the check stops as if the time had run out. */
  signal?: AbortSignal;
}

export interface HealthDatabase {
  check(connection: DatabaseConnection, scope: HealthScope, options?: HealthRequest): Promise<HealthAnswer>;
}

export interface HealthDatabaseOptions extends Partial<HealthLimits> {
  now?: () => number;
}

/** Why a section could not be read; undefined for what ends the whole check. */
function reasonOf(error: unknown): Unavailable | undefined {
  if (!(error instanceof pg.DatabaseError) || error.code?.startsWith(SESSION_ENDED)) return undefined;
  if (error.code === QUERY_CANCELED) return "timed_out";
  if (error.code === LOCK_NOT_AVAILABLE) return "locked";
  if (error.code === INSUFFICIENT_PRIVILEGE) return "denied";
  return "failed";
}

/** What ended the whole check, in words that never quote the database or its address. */
function checkError(error: unknown): unknown {
  if (error instanceof QueryError || error instanceof TypeError || error instanceof RangeError) return error;
  if (error instanceof pg.DatabaseError && !error.code?.startsWith(SESSION_ENDED)) {
    if (error.code === QUERY_CANCELED) return new QueryError("the database is too slow to answer the check", 408, "QUERY_TIMEOUT");
    return new QueryError("the database refused the check", 424, "QUERY_FAILED", undefined, error.code);
  }
  return new QueryError("the connection to the database was lost", 424, "DATABASE_UNREACHABLE");
}

/** Why it could not connect. */
function connectError(error: unknown): QueryError {
  if (error instanceof pg.DatabaseError && error.code === TOO_MANY_CONNECTIONS) return new QueryError("the database accepts no more connections", 424, "TOO_MANY_CONNECTIONS", undefined, error.code);
  const reason = connectReason(error);
  return new QueryError(reason ? `could not connect to the database: ${reason}` : "could not connect to the database", 424, "DATABASE_UNREACHABLE");
}

/**
 * Asks the server to cancel what a session runs: a connection of its own that sends the session's pid
 * and key and is closed by the server. It never throws; whether it worked is seen on the session.
 */
function cancelStatement(connection: DatabaseConnection, client: pg.Client): Promise<void> {
  const { processID, secretKey } = client as unknown as { processID?: number | null; secretKey?: number | null };
  // The key would travel in clear: with TLS the server's own check of the client ends the statement.
  if (connection.ssl || typeof processID !== "number" || typeof secretKey !== "number") return Promise.resolve();
  const request = Buffer.alloc(16);
  request.writeInt32BE(16, 0);
  request.writeInt32BE(80877102, 4);
  request.writeInt32BE(processID, 8);
  request.writeInt32BE(secretKey, 12);
  return new Promise((resolve) => {
    const socket = net.connect({ host: connection.host, port: connection.port }, () => socket.write(request));
    const done = () => {
      socket.destroy();
      resolve();
    };
    socket.setTimeout(CANCEL_WAIT_MS, done);
    socket.on("error", done);
    socket.on("close", done);
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createHealthDatabase({ now = Date.now, ...given }: HealthDatabaseOptions = {}): HealthDatabase {
  const limits = checkHealthLimits({ ...DEFAULT_HEALTH_LIMITS, ...given });
  /** The databases being checked, until their connection is closed. */
  const running = new Set<string>();
  /** The checks of the current UTC day, per database. */
  let day = 0;
  const today = new Map<string, number>();

  const opening =
    `BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = ${limits.statementTimeoutMs}; SET LOCAL lock_timeout = ${limits.lockTimeoutMs}; ` +
    // Names of tables come out with their schema; nothing the role may create is found first.
    "SET LOCAL search_path = pg_catalog, pg_temp; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL jit = off; SET LOCAL standard_conforming_strings = on";

  /** Refuses, before anything is claimed or opened, what may not start now. */
  function admit(key: string): void {
    const current = Math.floor(now() / DAY_MS);
    if (current !== day) {
      day = current;
      today.clear();
    }
    if (running.has(key)) throw new QueryError("a check of this database is already running: nothing ran, try again", 429, "WORKER_BUSY");
    if (running.size >= limits.maxConcurrent) throw new QueryError(`the worker is running the most health checks it runs at once (${limits.maxConcurrent}): nothing ran, try again`, 429, "WORKER_BUSY");
    if ((today.get(key) ?? 0) >= limits.dailyLimit) throw new QueryError(`this database had its ${limits.dailyLimit} health checks of the day: the count starts again at 00:00 UTC`, 429, "DAILY_LIMIT_REACHED");
  }

  async function read(client: pg.Client, connection: DatabaseConnection, scope: HealthScope, dropped: () => boolean, leftMs: () => number, report: (section: string, outcome: "ok" | Unavailable) => void): Promise<HealthAnswer> {
    const began = now();
    const query: HealthQuery = async (text, values) => {
      // The caller is gone: a section whose statement was cancelled must not be followed by another one.
      if (dropped()) throw new QueryError("the check was abandoned", 408, "QUERY_TIMEOUT");
      return (await client.query({ text, values })).rows;
    };
    await query(opening);
    const [server] = await query<{ version_num: number }>("SELECT current_setting('server_version_num')::int AS version_num");
    const versionNum = server!.version_num;
    if (versionNum >= 140000) await query(`SET LOCAL client_connection_check_interval = ${CLIENT_CHECK_MS}`);
    await checkRole(client);
    const readAt = new Date(now()).toISOString();
    // The last section to start must be able to use its whole statement_timeout.
    const hasTime = () => now() - began < limits.budgetMs && leftMs() > limits.statementTimeoutMs;
    const sections = await readHealth({ query, scope, reasonOf, hasTime, versionNum, report });
    // Each link of this service has a role of its own, so the role's sessions are the link's.
    return { engine: "postgresql", scope, read_at: readAt, database: connection.database, user: connection.user, own_sessions: "link", ...sections };
  }

  return {
    async check(connection, scope, { timeLeftMs = HEALTH_DEADLINE_MS, onTurn, note = () => {}, signal } = {}) {
      const called = now();
      const deadline = Math.min(timeLeftMs, HEALTH_DEADLINE_MS);
      const leftMs = () => deadline - (now() - called);
      const key = `${connection.host}:${connection.port}/${connection.database}`;
      admit(key);
      running.add(key);
      let client: pg.Client;
      try {
        await onTurn?.(leftMs());
        if (leftMs() <= 0) throw new QueryError("the time this check had ran out before the database was asked", 408, "QUERY_TIMEOUT");
        client = new pg.Client({
          host: connection.host,
          port: connection.port,
          database: connection.database,
          user: connection.user,
          password: connection.password,
          ssl: connection.ssl,
          connectionTimeoutMillis: Math.ceil(Math.min(HEALTH_CONNECT_TIMEOUT_MS, leftMs())),
          application_name: HEALTH_APPLICATION_NAME,
        });
      } catch (error) {
        running.delete(key);
        throw error;
      }
      today.set(key, (today.get(key) ?? 0) + 1);
      // A socket that dies fails the statement in flight with the same error; without a listener the event would end the process.
      client.on("error", () => {});

      let isDropped = false;
      const outcomes: string[] = [];
      let last = now();
      const report = (section: string, outcome: string) => {
        outcomes.push(`${section} ${outcome} ${now() - last} ms`);
        last = now();
      };
      const work = async (): Promise<HealthAnswer> => {
        try {
          try {
            await client.connect();
          } catch (error) {
            throw connectError(error);
          }
          last = now();
          return await read(client, connection, scope, () => isDropped, leftMs, report);
        } catch (error) {
          throw checkError(error);
        } finally {
          // The transaction only read: closing the connection ends it.
          await client.end().catch(() => {});
        }
      };
      // The database is free for another check once this one's connection is closed, not when its caller leaves.
      const ended = work().finally(() => running.delete(key));

      let timer: ReturnType<typeof setTimeout> | undefined;
      let leave = () => {};
      const outOfTime = new Promise<never>((_, reject) => {
        leave = () => {
          if (isDropped) return;
          isDropped = true;
          reject(new QueryError("the database did not answer the whole check in time", 408, "QUERY_TIMEOUT"));
          void stop(connection, client, ended);
        };
        timer = setTimeout(leave, leftMs());
        signal?.addEventListener("abort", leave);
        if (signal?.aborted) leave();
      });
      try {
        return await Promise.race([ended, outOfTime]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", leave);
        if (outcomes.length) note(outcomes.join(", "));
      }
    },
  };
}

/** Cancels what an abandoned check still runs, and drops its connection when it does not end by itself. */
async function stop(connection: DatabaseConnection, client: pg.Client, ended: Promise<unknown>): Promise<void> {
  let settled = false;
  const settle = ended.then(
    () => void (settled = true),
    () => void (settled = true),
  );
  for (let attempt = 0; attempt < CANCEL_TRIES && !settled; attempt++) {
    await cancelStatement(connection, client);
    await Promise.race([settle, sleep(CANCEL_WAIT_MS)]);
  }
  if (!settled) (client as unknown as { connection: { stream: net.Socket } }).connection.stream.destroy();
}
