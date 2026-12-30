/**
 * PostgreSQL with the connection a link resolves to, one connection per request: opened for it,
 * closed after it, never pooled, so nothing a statement leaves behind (session settings, advisory
 * locks, prepared statements) reaches another request.
 *
 * Read-only is the database's doing, not this module's: nothing here reads the SQL. Every read
 * runs inside
 *
 *   BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = <budget>; SET LOCAL bytea_output = 'hex'; SET LOCAL standard_conforming_strings = on
 *   <the caller's statement, through the extended query protocol: one statement, or the server refuses it>
 *   ROLLBACK
 *
 * A write (`mode: "write"`, which the handler allows only after classify.ts and, for what is
 * destructive, an approval) runs the same way inside READ WRITE and ends in COMMIT, only when the
 * statement ran to its end and the reading of its rows succeeded; anything else rolls back. A read
 * stops at `limit + 1` rows; a write does not, since the rows it never produces would never run what
 * they call: past the answer's rows, it reads the rest and drops it.
 *
 * and the connection is closed whatever happened. What that does and does not stop is in the
 * README; the real boundary is the database role the link connects as. So before the caller's
 * statement, inside the same transaction, the role is checked (checkRole): a superuser role, or
 * one that can become a superuser, is refused, and so is a role the check cannot read.
 *
 * Memory: each row is read into the answer (or dropped) as it arrives, and the bytes of each
 * message the database sends are counted on the socket, before the driver holds the message whole
 * (rowMaxBytes). At most `maxConcurrent` requests hold a connection at once.
 */
import net from "node:net";
import pg from "pg";
import Cursor from "pg-cursor";
import { type Cell, builtinTypeName, readCell, typeNameOf } from "./cells";
import type { DatabaseConnection } from "./connection";

export interface Column {
  name: string;
  /** The type's name as `pg_type.typname` has it (`int4`, `text`, `timestamptz`, `_int4` for `int4[]`). */
  type: string;
}

export interface QueryResult {
  columns: Column[];
  /** One list of cells per row, in the columns' order: a list, so two columns may share a name. */
  rows: Cell[][];
  /** How many rows this answer holds. */
  row_count: number;
  /** The statement had more rows than `limit`, or the answer reached its size cap. A write still ran to its end. */
  truncated: boolean;
  /**
   * The cells whose text was cut (cells.ts, CELL_MAX), each as `[row, column, length]`: its place in
   * `rows` (both counted from 0) and the length in characters of the whole text. A list of values,
   * never an object keyed by place (a list keeps its shape through any key rewrite). Empty when nothing was cut.
   */
  cut_cells: Array<[row: number, column: number, length: number]>;
  /** From sending the statement to reading its last row, in milliseconds. */
  elapsed_ms: number;
  /** A write's rows inserted, updated or deleted (or selected, for a SELECT), from its command tag; only on a write, null when it sent no tag. */
  rows_affected?: number | null;
  /**
   * The verb of the command tag (`SELECT`, `SHOW`, `EXPLAIN`, `SET`, …). Null when the server sent
   * no tag: it sends one only once a statement ran to its end, so not when the row limit stopped
   * a read first, and not for an empty statement (a comment alone). A write always runs to its end.
   */
  command: string | null;
}

export interface DescribedColumn {
  name: string;
  type: string;
  nullable: boolean;
}

export interface DescribedTable {
  name: string;
  /** `table`: an ordinary or partitioned table. `view`: a view or materialized view. */
  kind: "table" | "view";
  columns: DescribedColumn[];
}

export interface DescribedSchema {
  name: string;
  tables: DescribedTable[];
}

export interface DatabaseDescription {
  engine: "postgresql";
  database: string;
  schemas: DescribedSchema[];
  /** A cap (tables, or columns in total) cut the description. */
  truncated: boolean;
}

/** What one request may add to the worker's own limits. */
export interface RequestOptions {
  /**
   * How long the caller can still use the answer, in milliseconds from the call, waiting for a turn
   * included: a sync read's execution has a time service-api waits for it (syncAction.ts).
   * A request still waiting for its turn when it runs out is WORKER_BUSY; one that gets its turn
   * with less than MIN_TIME_LEFT_MS gives it back without connecting; both ran nothing. One still
   * running then is dropped as QUERY_TIMEOUT, and so ends one with less than that once connected, its
   * statement not sent. No statement may run on the server for longer than what is left once
   * connected. Without it, only the worker's own `deadlineMs` holds.
   */
  timeLeftMs?: number;
  /**
   * Runs once the request has its turn, before the connection opens, with the milliseconds the request
   * has left; it counts against them. If it throws, the turn is given back, nothing connects and the
   * request ends with that error.
   */
  onTurn?: (leftMs: number) => Promise<void>;
}

export interface Database {
  describe(connection: DatabaseConnection, options?: RequestOptions): Promise<DatabaseDescription>;
  query(connection: DatabaseConnection, sql: string, limit: number, mode?: TransactionMode, options?: RequestOptions): Promise<QueryResult>;
}

/**
 * What the database answered instead of a result. Below 500 on purpose, all three: they are about
 * the caller's statement or the link's database, not a broken worker, so they travel as a result
 * (`{ error }`) and reach the caller with their code.
 */
/** `read`: READ ONLY, always rolled back. `write`: READ WRITE, committed when the statement succeeded. */
export type TransactionMode = "read" | "write";

export class QueryError extends Error {
  /**
   * `position`: where in the statement the database places the error, 1-based in characters.
   * `sqlstate`: the five characters PostgreSQL classes the error with (`42P01`), for a QUERY_FAILED it raised.
   */
  constructor(message: string, readonly status: number, readonly code = "QUERY_FAILED", readonly position?: number, readonly sqlstate?: string) {
    super(message);
    this.name = "QueryError";
  }
}

/** Replaces every occurrence of the secrets in a message; empty secrets are ignored. */
export function redact(message: string, secrets: Array<string | undefined>): string {
  let out = message;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[redacted]");
  return out;
}

export const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 3000;
/** A request with less time left than this is not started: it would be stopped before it could answer. */
export const MIN_TIME_LEFT_MS = 100;
/** 512 KiB of JSON rows: an answer is kept on the link action as one sealed result (seal.ts SEALED_MAX_BYTES). */
export const DEFAULT_RESULT_MAX_BYTES = 524_288;
/**
 * 4 MiB: the most bytes one message of the database (a row, in practice) may take as it arrives.
 * The driver holds a message whole until its last byte, then turns it into text, so a cap checked
 * on the parsed row (resultMaxBytes) comes after the memory is spent. Eight times resultMaxBytes,
 * because a cell is cut to CELL_MAX characters: a row of long cells takes far more on the wire
 * than in the answer, and a `bytea` arrives as hex (two characters a byte), so a 2 MiB `bytea`
 * per row still passes. Held to a few times this per request: the driver's buffer and the row's text.
 */
export const DEFAULT_ROW_MAX_BYTES = 4_194_304;
/**
 * Requests that hold a connection at once, each held to a few times rowMaxBytes and its answer,
 * so 8 keeps the worker within tens of MiB for them and opens at most 8 connections to databases.
 */
export const DEFAULT_MAX_CONCURRENT = 8;
export const DESCRIBE_MAX_TABLES = 200;
export const DESCRIBE_MAX_COLUMNS = 3000;

interface Options {
  /** `statement_timeout` of every request's transaction, in milliseconds; less when the request's time left is less. */
  statementTimeoutMs?: number;
  /** How long opening the connection may take. */
  connectTimeoutMs?: number;
  /** The most bytes of JSON the rows of one answer take. */
  resultMaxBytes?: number;
  /** The most bytes one message of the database may take as it arrives (DEFAULT_ROW_MAX_BYTES); past it the request ends as RESULT_TOO_LARGE. */
  rowMaxBytes?: number;
  /** Requests that hold a connection at once (DEFAULT_MAX_CONCURRENT); the others wait their turn, each for at most `deadlineMs`. */
  maxConcurrent?: number;
  /** Rows per fetch from the statement's portal, until the answer is full. */
  fetchRows?: number;
  /**
   * How long a whole request may take before its connection is dropped: the worker's own clock,
   * for a database that stops answering (`statement_timeout` is the server's). By default the
   * connect budget, two statements' worth and five seconds. It starts once the request has its
   * turn; waiting for one is bounded by the same amount. A request's `timeLeftMs` (RequestOptions)
   * shortens both when it is less.
   */
  deadlineMs?: number;
  maxTables?: number;
  maxColumns?: number;
  /**
   * Lets a superuser role run (checkRole is skipped). Only the integration tests set it, to show
   * that the read-only transaction refuses a write on its own; the worker never does.
   */
  allowSuperuser?: boolean;
  now?: () => number;
  /** Where what the driver said about a failed connection goes: the worker's log, never the answer. */
  warn?: (message: string) => void;
}

/** Every value as the text PostgreSQL sent: cells.ts decides what it becomes. */
const RAW_TEXT = { getTypeParser: () => (value: string) => value } as unknown as pg.CustomTypesConfig;

/** The handlers the driver calls on the cursor, one message at a time, that query() replaces. */
interface CursorHandlers {
  handleRowDescription(message: { fields: pg.FieldDef[] }): void;
  handleDataRow(message: { fields: Array<string | null> }): void;
  handleCopyData(): void;
}

/** `query_canceled`: what `statement_timeout` raises (and a cancel request from an administrator). */
const QUERY_CANCELED = "57014";
/** `admin_shutdown`, `crash_shutdown`, `cannot_connect_now`: the session is over, whatever the statement was. */
const SESSION_ENDED = "57P";

/** `read_only_sql_transaction`: the statement would write, and every request's transaction is read-only. */
const READ_ONLY_TRANSACTION = "25006";
/** `syntax_error`, raised by this server routine when one request carries several statements. The routine's name does not change with the server's language; the message does. */
const SYNTAX_ERROR = "42601";
const SEVERAL_STATEMENTS_ROUTINE = "exec_parse_message";

/** Class 57, operator intervention: a cancel, the statement timeout, a server shutting down. */
const OPERATOR_INTERVENTION = "57";

/**
 * Whether the session's role is a superuser, or a member of one (it could SET ROLE to it): true for
 * any of them. The role itself counts as its own member.
 */
export const ROLE_CHECK = "SELECT pg_catalog.bool_or(r.rolsuper) FROM pg_catalog.pg_roles AS r WHERE pg_catalog.pg_has_role(session_user, r.oid, 'MEMBER')";

/** What checkRole needs of a connection. */
export interface RoleCheckClient {
  query(config: { text: string; rowMode: "array"; types: pg.CustomTypesConfig }): Promise<{ rows: unknown[][] }>;
}

/**
 * The query explorer does not run with a superuser role: a link with admin access is refused
 * (ROLE_NOT_SUPPORTED). A check that does not answer `f` refuses too (ROLE_CHECK_FAILED); a
 * connection lost or a statement canceled meanwhile keeps its own code.
 */
export async function checkRole(client: RoleCheckClient): Promise<void> {
  let rows: unknown[][];
  try {
    ({ rows } = await client.query({ text: ROLE_CHECK, rowMode: "array", types: RAW_TEXT }));
  } catch (error) {
    if (error instanceof pg.DatabaseError && !error.code?.startsWith(OPERATOR_INTERVENTION)) throw new QueryError(`the link's database role could not be checked: ${error.message}`, 424, "ROLE_CHECK_FAILED");
    throw error;
  }
  const superuser = rows[0]?.[0];
  if (superuser === "t") throw new QueryError("the query explorer does not run with a superuser role: use a link without admin access", 422, "ROLE_NOT_SUPPORTED");
  if (superuser !== "f") throw new QueryError("the link's database role could not be checked", 424, "ROLE_CHECK_FAILED");
}

/** A SQLSTATE: five digits or capital letters. */
const SQLSTATE = /^[0-9A-Z]{5}$/;

const messageOf = (error: unknown): string => (error as { message?: string })?.message ?? String(error);

/** Socket errors that mean nothing answered at the database's address. */
const NO_ANSWER = new Set(["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT"]);
/** `invalid_password` and `invalid_authorization_specification`: the server knows the role and will not let it in. */
const ROLE_REFUSED = new Set(["28P01", "28000"]);
/** `invalid_catalog_name`: no database of that name on the server. */
const NO_SUCH_DATABASE = "3D000";

/**
 * Why a connection could not be opened, in words that are safe to show: the driver's own text names
 * the database's address and its user, and those stay in the worker's log.
 */
export function connectReason(error: unknown): string | undefined {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === "string") {
    if (NO_ANSWER.has(code)) return "nothing answered at its address";
    if (ROLE_REFUSED.has(code)) return "it did not accept the link's user";
    if (code === NO_SUCH_DATABASE) return "the link's database does not exist on it";
  }
  // What the driver throws when `connectionTimeoutMillis` passes.
  if (messageOf(error) === "timeout expired") return "it did not answer in time";
  return undefined;
}

/** A failure once connected: what the server reported about the statement, or a connection that died. */
function statementError(error: unknown, statementTimeoutMs: number, elapsedMs: number): QueryError {
  if (error instanceof QueryError) return error;
  // No SQLSTATE: the socket died. Class 57P (the server is shutting down, or an administrator ended the session): the server closed it.
  // The server's own goodbye is safe to pass on; what a dead socket reports can name the database's address.
  if (error instanceof pg.DatabaseError && error.code?.startsWith(SESSION_ENDED)) return new QueryError(`the connection to the database was lost: ${error.message}`, 424, "DATABASE_UNREACHABLE");
  if (!(error instanceof pg.DatabaseError)) return new QueryError("the connection to the database was lost", 424, "DATABASE_UNREACHABLE");
  if (error.code === QUERY_CANCELED) {
    // The timeout and a cancel (an administrator's, or the statement's own) share the SQLSTATE and
    // differ only in a message that changes with the server's language. The clock tells them apart:
    // a statement stopped before its budget was up was not stopped by the budget.
    if (elapsedMs < statementTimeoutMs) return new QueryError(error.message, 409, "QUERY_CANCELED");
    return new QueryError(`${error.message} (statements may run for ${statementTimeoutMs} ms)`, 408, "QUERY_TIMEOUT");
  }
  // The two refusals that are this worker's own rules, told apart from a mistake in the statement.
  if (error.code === READ_ONLY_TRANSACTION) return new QueryError(error.message, 400, "READ_ONLY");
  if (error.code === SYNTAX_ERROR && error.routine === SEVERAL_STATEMENTS_ROUTINE) return new QueryError(error.message, 400, "SEVERAL_STATEMENTS");
  // The position is 1-based, in characters of the statement as the caller wrote it: it is sent untouched.
  // The SQLSTATE and the position are in the message too, in that order, for a reader that keeps only an error's code and message.
  const position = error.position === undefined ? undefined : Number(error.position);
  const sqlstate = error.code !== undefined && SQLSTATE.test(error.code) ? error.code : undefined;
  return new QueryError(`${error.message}${sqlstate === undefined ? "" : ` (SQLSTATE ${sqlstate})`}${position === undefined ? "" : ` (position ${position})`}`, 400, "QUERY_FAILED", position, sqlstate);
}

const positiveInteger = (value: number, name: string): number => {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer, not ${value}`);
  return value;
};

export function createPostgres({
  statementTimeoutMs = DEFAULT_STATEMENT_TIMEOUT_MS,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  resultMaxBytes = DEFAULT_RESULT_MAX_BYTES,
  rowMaxBytes = DEFAULT_ROW_MAX_BYTES,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  fetchRows = 100,
  deadlineMs = connectTimeoutMs + 2 * statementTimeoutMs + 5000,
  maxTables = DESCRIBE_MAX_TABLES,
  maxColumns = DESCRIBE_MAX_COLUMNS,
  allowSuperuser = false,
  now = Date.now,
  warn = (message: string) => console.error(message),
}: Options = {}): Database {
  // Written into the transaction's opening statement: an integer, checked once, here.
  positiveInteger(statementTimeoutMs, "statementTimeoutMs");
  positiveInteger(connectTimeoutMs, "connectTimeoutMs");
  positiveInteger(resultMaxBytes, "resultMaxBytes");
  positiveInteger(rowMaxBytes, "rowMaxBytes");
  positiveInteger(maxConcurrent, "maxConcurrent");
  positiveInteger(fetchRows, "fetchRows");
  positiveInteger(deadlineMs, "deadlineMs");
  // standard_conforming_strings: classify.ts reads `'a\'` as a whole string; with it off, the server would not.
  const opening = (mode: TransactionMode, timeoutMs: number) =>
    `BEGIN TRANSACTION ${mode === "write" ? "READ WRITE" : "READ ONLY"}; SET LOCAL statement_timeout = ${timeoutMs}; SET LOCAL bytea_output = 'hex'; SET LOCAL standard_conforming_strings = on`;

  // The turns on the database: `free` requests may still start; the others wait in order of arrival.
  let free = maxConcurrent;
  const waiting: Array<() => void> = [];
  const leave = () => {
    const next = waiting.shift();
    if (next) next();
    else free++;
  };
  const busy = (waitedMs: number) => new QueryError(`the worker is running the most requests it runs at once (${maxConcurrent}) and none ended within ${waitedMs} ms: nothing ran, try again`, 429, "WORKER_BUSY");
  /** Waits for a turn, at most `waitMs` (WORKER_BUSY after that); resolves once the request has one, and must `leave` it then. */
  const turn = (waitMs: number): Promise<void> => {
    if (free > 0) {
      free--;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const granted = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(granted), 1);
        reject(busy(waitMs));
      }, waitMs);
      waiting.push(granted);
    });
  };

  const tooLarge = (mode: TransactionMode) =>
    new QueryError(
      `a row of the answer takes more than ${rowMaxBytes} bytes as the database sends it${mode === "write" ? ": the statement was stopped and rolled back, nothing was applied" : ": select fewer or shorter columns"}`,
      413,
      "RESULT_TOO_LARGE",
    );

  /**
   * Runs `work` on a connection of its own, inside a transaction of `mode`; a write commits when
   * `work` succeeded, everything else rolls back, and the connection closes on every path. `abandon` ends the request at once with a statement still in flight: the
   * connection is dropped, which is the only way to stop it, and the server rolls back what a
   * dropped connection leaves.
   */
  async function inTransaction<T>(connection: DatabaseConnection, mode: TransactionMode, work: (client: pg.Client, abandon: (error: QueryError) => void) => Promise<T>, { timeLeftMs, onTurn }: RequestOptions = {}): Promise<T> {
    const called = now();
    await turn(timeLeftMs === undefined ? deadlineMs : Math.min(deadlineMs, timeLeftMs));
    // With the turn in hand and before the connection opens: a turn that came once the caller had
    // too little time left runs nothing, and one that came in time runs no longer than what is left.
    const leftNow = () => (timeLeftMs === undefined ? deadlineMs : Math.min(deadlineMs, timeLeftMs - (now() - called)));
    let left = leftNow();
    if (left < MIN_TIME_LEFT_MS) {
      leave();
      throw new QueryError(`a turn on the database came with too little left of the ${timeLeftMs} ms this request had: nothing ran, try again`, 429, "WORKER_BUSY");
    }
    if (onTurn) {
      try {
        await onTurn(left);
        left = leftNow();
        if (left < MIN_TIME_LEFT_MS) throw new QueryError(`the ${timeLeftMs} ms this request had ran out before the database was asked`, 408, "QUERY_TIMEOUT");
      } catch (error) {
        leave();
        throw error;
      }
    }
    let abandon!: (error: QueryError) => void;
    // Bytes received since the driver last read a whole message: a row, a command tag, a notice.
    let received = 0;
    let socket: net.Socket | undefined;
    let connected = false;
    const client = new pg.Client({
      host: connection.host,
      port: connection.port,
      database: connection.database,
      user: connection.user,
      password: connection.password,
      ssl: connection.ssl,
      connectionTimeoutMillis: connectTimeoutMs,
      application_name: "np-sql-browser",
      // The driver's own default (a plain socket), with its bytes counted as they arrive. With TLS
      // the driver wraps this socket, and the count is of the encrypted bytes, a few more.
      stream: () => {
        socket = new net.Socket();
        socket.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > rowMaxBytes) abandon(tooLarge(mode));
        });
        return socket;
      },
    });
    client.connection.on("message", () => {
      received = 0;
    });
    // A socket that dies fails the statement in flight with the same error; without a listener the event would end the process.
    client.on("error", () => {});
    let dropped = false;
    const abandoned = new Promise<never>((_, reject) => {
      abandon = (error) => {
        // Once: a COPY keeps sending data until the socket is gone.
        if (dropped) return;
        dropped = true;
        reject(error);
        // With a statement in flight the driver closes the socket instead of waiting for it. Still
        // connecting, the driver's `end` would leave its connect unsettled for good, and the turn
        // with it: the socket is closed instead, which fails the connect.
        if (connected) void client.end().catch(() => {});
        else socket?.destroy();
      };
    });
    const request = async (): Promise<T> => {
      try {
        await client.connect();
        connected = true;
      } catch (error) {
        await client.end();
        // A connect the worker cut itself (abandon) did not fail: the request already ended with its own error.
        if (!dropped) warn(`[sql-browser] could not connect to ${connection.host}:${connection.port}/${connection.database} as ${connection.user}: ${messageOf(error)}`);
        const reason = connectReason(error);
        throw new QueryError(reason ? `could not connect to the database: ${reason}` : "could not connect to the database", 424, "DATABASE_UNREACHABLE");
      }
      const began = now();
      // Closing the connection does not stop a statement on the server, so its own timeout must not outlast the
      // request. Counted here, once connected; at least MIN_TIME_LEFT_MS, since 0 would be no timeout at all.
      const remaining = Math.floor(leftNow());
      const timeoutMs = Math.min(statementTimeoutMs, remaining);
      let committed = false;
      try {
        if (remaining < MIN_TIME_LEFT_MS) throw new QueryError(`the ${timeLeftMs} ms this request had ran out while connecting: the statement was not run`, 408, "QUERY_TIMEOUT");
        await client.query(opening(mode, timeoutMs));
        if (!allowSuperuser) await checkRole(client);
        const result = await work(client, abandon);
        if (mode === "write") {
          await client.query("COMMIT");
          committed = true;
        }
        return result;
      } catch (error) {
        const failure = statementError(error, timeoutMs, now() - began);
        // A connection the worker dropped itself (abandon) was not lost: the request already ended with its own error.
        if (failure.code === "DATABASE_UNREACHABLE" && !(error instanceof QueryError) && !dropped) warn(`[sql-browser] the connection to ${connection.host}:${connection.port}/${connection.database} was lost: ${messageOf(error)}`);
        throw failure;
      } finally {
        // Nothing uncommitted is kept: a rollback that cannot be sent is a connection already gone, and closing it ends the transaction.
        if (!committed) await client.query("ROLLBACK").catch(() => {});
        await client.end();
      }
    };
    const outOfTime = left < deadlineMs ? new QueryError(`the request did not end within the ${left} ms it had left`, 408, "QUERY_TIMEOUT") : new QueryError(`the database did not answer within ${deadlineMs} ms`, 424, "DATABASE_UNREACHABLE");
    const deadline = setTimeout(() => abandon(outOfTime), left);
    const running = request();
    // The turn is given back once the connection is closed, not when an abandoned request stops waiting for it.
    running.then(leave, leave);
    try {
      return await Promise.race([running, abandoned]);
    } finally {
      clearTimeout(deadline);
    }
  }

  /** The names of the types `pg_type` knows among `typeIds`. */
  async function lookUpTypeNames(client: pg.Client, typeIds: number[]): Promise<Map<number, string>> {
    if (!typeIds.length) return new Map();
    const { rows } = await client.query<[string, string]>({ text: "SELECT oid, typname FROM pg_catalog.pg_type WHERE oid = ANY($1::oid[])", values: [typeIds], rowMode: "array", types: RAW_TEXT });
    return new Map(rows.map(([oid, name]) => [Number(oid), name]));
  }

  return {
    query: (connection, sql, limit, mode = "read", options) =>
      inTransaction(connection, mode, async (client, abandon) => {
        const started = now();
        // Parse, Bind, Describe, then Execute with a row count: the server keeps the rest.
        const cursor = client.query(new Cursor<Array<string | null>>(sql, [], { rowMode: "array", types: RAW_TEXT }));
        const handlers = cursor as unknown as CursorHandlers;
        // COPY … TO STDOUT answers outside the row protocol, past any row count, and the cursor has no place for it: refused at its first data.
        handlers.handleCopyData = () => abandon(new QueryError("COPY … TO STDOUT is not supported: SELECT the rows instead", 400, "QUERY_FAILED"));

        const rows: Cell[][] = [];
        const cutCells: QueryResult["cut_cells"] = [];
        let fields: pg.FieldDef[] = [];
        let truncated = false;
        let bytes = 0;
        /** Rows the fetch in flight brought, kept or not. */
        let arrived = 0;
        /** What reading a row threw: raised from the fetch, never from the driver's socket handler. */
        let failed: { error: unknown } | undefined;
        const keep = (raw: Array<string | null>) => {
          if (rows.length === limit) {
            truncated = true;
            return;
          }
          const read = raw.map((value, index) => readCell(fields[index]!.dataTypeID, value));
          const row = read.map(({ cell }) => cell);
          const size = Buffer.byteLength(JSON.stringify(row)) + 1;
          if (bytes + size > resultMaxBytes) {
            truncated = true;
            return;
          }
          // A cut cell holds CELL_MAX characters, so the size cap bounds how many there can be: the list needs no cap of its own.
          read.forEach(({ length }, column) => {
            if (length !== undefined) cutCells.push([rows.length, column, length]);
          });
          rows.push(row);
          bytes += size;
        };
        const describeRows = handlers.handleRowDescription.bind(cursor);
        handlers.handleRowDescription = (message) => {
          fields = message.fields;
          describeRows(message);
        };
        // Each row is read into the answer as it arrives, or dropped once the answer is full: the
        // cursor would otherwise keep every row of a fetch whole until the fetch ends.
        handlers.handleDataRow = ({ fields: raw }) => {
          arrived++;
          if (truncated || failed) return;
          try {
            keep(raw);
          } catch (error) {
            failed = { error };
          }
        };
        /** One Execute of `count` rows (0: every row left) and its end: the portal suspended, or the statement's command tag. */
        const fetch = async (count: number): Promise<pg.QueryResult> => {
          arrived = 0;
          const result = await new Promise<pg.QueryResult>((resolve, reject) => cursor.read(count, (error, _rows, result) => (error ? reject(error) : resolve(result))));
          if (failed) throw failed.error;
          return result;
        };

        let ended: pg.QueryResult | undefined;
        /** Rows of the fetches before the last one. */
        let pulled = 0;
        for (;;) {
          // A read never takes more than `limit + 1` rows from the server: the extra one only says there were more.
          const asked = Math.min(fetchRows, limit + 1 - pulled);
          const result = await fetch(asked);
          // Fewer rows than asked for: the statement ran to its end, and only then is there a command tag.
          if (arrived < asked) {
            ended = result;
            break;
          }
          pulled += arrived;
          if (truncated) break;
        }
        // A write runs to its end before COMMIT: the rows past the answer are read and dropped, so
        // the statement does all it was asked to (one row at a time, under the same caps and clock).
        if (!ended && mode === "write") ended = await fetch(0);
        const command = ended ? ended.command : null;
        // The tag counts only the rows of the Execute it ends (`SELECT 149` after 51 rows were fetched): the earlier ones are added.
        const rowsAffected = ended && typeof ended.rowCount === "number" ? pulled + ended.rowCount : null;
        // A read stopped half way holds the connection until its portal is closed. (One that failed does not: the driver has already resynchronized.)
        await cursor.close();
        const elapsed = now() - started;
        const unnamed = [...new Set(fields.map((field) => field.dataTypeID))].filter((typeId) => builtinTypeName(typeId) === undefined);
        const looked = await lookUpTypeNames(client, unnamed);
        return { columns: fields.map((field) => ({ name: field.name, type: typeNameOf(field.dataTypeID, looked) })), rows, row_count: rows.length, truncated, cut_cells: cutCells, elapsed_ms: elapsed, command, ...(mode === "write" ? { rows_affected: rowsAffected } : {}) };
      }, options),

    describe: (connection, options) =>
      inTransaction(connection, "read", async (client) => {
        // User schemas only: not the system's (`pg_catalog`, `pg_toast`, temporary ones: all `pg_*`) nor `information_schema`.
        const tables = await client.query<[string, string, string, string]>({
          text: `SELECT c.oid, n.nspname, c.relname, c.relkind
                 FROM pg_catalog.pg_class AS c
                 JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                 WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
                 ORDER BY n.nspname, c.relname
                 LIMIT $1`,
          values: [maxTables + 1],
          rowMode: "array",
          types: RAW_TEXT,
        });
        const listed = tables.rows.slice(0, maxTables);
        const columns = await client.query<[string, string, string, string]>({
          text: `SELECT a.attrelid, a.attname, t.typname, a.attnotnull
                 FROM pg_catalog.pg_attribute AS a
                 JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
                 JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                 JOIN pg_catalog.pg_type AS t ON t.oid = a.atttypid
                 WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
                 ORDER BY n.nspname, c.relname, a.attnum
                 LIMIT $2`,
          values: [listed.map(([oid]) => oid), maxColumns + 1],
          rowMode: "array",
          types: RAW_TEXT,
        });
        const byTable = new Map<string, DescribedColumn[]>(listed.map(([oid]) => [oid, []]));
        for (const [tableOid, name, type, notNull] of columns.rows.slice(0, maxColumns)) byTable.get(tableOid)!.push({ name, type, nullable: notNull !== "t" });

        const schemas: DescribedSchema[] = [];
        for (const [oid, schema, name, kind] of listed) {
          if (schemas.at(-1)?.name !== schema) schemas.push({ name: schema, tables: [] });
          schemas.at(-1)!.tables.push({ name, kind: kind === "v" || kind === "m" ? "view" : "table", columns: byTable.get(oid)! });
        }
        return { engine: "postgresql" as const, database: connection.database, schemas, truncated: tables.rows.length > maxTables || columns.rows.length > maxColumns };
      }, options),
  };
}
