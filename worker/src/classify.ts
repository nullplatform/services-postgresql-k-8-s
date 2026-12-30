/**
 * What a statement may do to the database, read from its words: `read`, `write` (adds without
 * touching what is there) or `destructive` (changes or removes what is there, or anything this
 * module does not recognize). The worker uses it to pick the path a statement takes:
 *
 *   read         run-query, inside a read-only transaction
 *   write        run-write, committed, no approval
 *   destructive  only through the link action, after its approval
 *
 * It fails closed: a statement it cannot place is destructive, and so is text its lexer cannot read
 * the way PostgreSQL's does (an unterminated quote or comment). It is not the only check on a read:
 * run-query still runs inside READ ONLY, so a read that writes anyway (a function with side
 * effects) is refused by the database and then treated as destructive. A write that calls such a
 * function is the known gap: words cannot tell what a function does.
 *
 * READ ONLY does not stop everything that is not a write, though. A call to one of PostgreSQL's
 * functions that act on the server or on other sessions (SERVER_FUNCTIONS) is destructive whatever
 * the verb: `SELECT pg_terminate_backend(pid)` closes the application's own connections, since the
 * worker connects as the link's user, and PostgreSQL lets a role signal its own backends.
 */
export type StatementKind = "read" | "write" | "destructive";

export interface Classification {
  kind: StatementKind;
  /** The statement's first word, upper case (`SELECT`, `INSERT`, `DELETE`), or `null` for an empty one. */
  verb: string | null;
  /** The words that made it destructive, when it is. */
  reasons: string[];
}

/** First words of statements that only read (and session settings that the transaction discards). */
const READ_VERBS = new Set(["SELECT", "WITH", "VALUES", "TABLE", "EXPLAIN", "SHOW", "SET", "RESET"]);
/** First words of statements that only add. */
const WRITE_VERBS = new Set(["INSERT", "CREATE"]);
/** Words that change or remove what exists, wherever they appear (`WITH x AS (DELETE …)`, `ON CONFLICT DO UPDATE`). */
const DESTRUCTIVE_WORDS = new Set(["UPDATE", "DELETE", "DROP", "TRUNCATE", "ALTER", "GRANT", "REVOKE", "MERGE"]);
/** What a CREATE may make and still only add: a function, trigger, rule or role can change everything after it. */
const CREATE_OBJECTS = new Set(["TABLE", "INDEX", "VIEW", "SCHEMA", "SEQUENCE", "TYPE", "UNIQUE", "TEMP", "TEMPORARY", "UNLOGGED", "MATERIALIZED"]);
/**
 * PostgreSQL's functions that READ ONLY lets run and that do more than read data: they signal or end
 * other sessions, take advisory locks the application waits on, change settings, emit
 * notifications, reach another server or the server's own files, reset statistics, touch
 * replication and backups, or run SQL given as a string, where this lexer cannot see it.
 */
const SERVER_FUNCTIONS = new Set([
  "PG_CANCEL_BACKEND", "PG_TERMINATE_BACKEND", "PG_RELOAD_CONF", "PG_ROTATE_LOGFILE", "PG_LOG_BACKEND_MEMORY_CONTEXTS",
  "PG_PROMOTE", "PG_SWITCH_WAL", "PG_NOTIFY", "SET_CONFIG", "PG_STAT_FILE", "LOREAD", "LOWRITE",
  "PG_IMPORT_SYSTEM_COLLATIONS", "PG_STAT_STATEMENTS_RESET", "PG_START_BACKUP", "PG_STOP_BACKUP",
  "QUERY_TO_XML", "QUERY_TO_XMLSCHEMA", "QUERY_TO_XML_AND_XMLSCHEMA", "CURSOR_TO_XML", "CURSOR_TO_XMLSCHEMA", "TS_STAT", "TS_REWRITE",
]);
/** The families of SERVER_FUNCTIONS, by the start of their names (`pg_advisory_lock`, `dblink_exec`, `lo_import`, `pg_read_file`, ...). */
const SERVER_FUNCTION_PREFIXES = [
  "PG_ADVISORY_", "PG_TRY_ADVISORY_", "DBLINK", "LO_", "PG_READ_", "PG_LS_", "PG_FILE_", "PG_STAT_RESET",
  "PG_CREATE_", "PG_DROP_REPLICATION_SLOT", "PG_REPLICATION_ORIGIN_", "PG_LOGICAL_", "PG_COPY_", "PG_BACKUP_", "PG_WAL_REPLAY_",
];
const isServerFunction = (name: string) => SERVER_FUNCTIONS.has(name) || SERVER_FUNCTION_PREFIXES.some((prefix) => name.startsWith(prefix));

/**
 * What PostgreSQL's lexer (`scan.l`) reads as part of an identifier: ASCII letters and `_`, and
 * every character past ASCII, since it takes any byte >= 0x80 (`año`, `tñE` and `x€` are each one
 * identifier); after the first, digits and `$` too. A dollar quote's tag is made the same way, less `$`.
 */
export const identStart = (c: string | undefined) => c !== undefined && (/[A-Za-z_]/.test(c) || c.charCodeAt(0) >= 0x80);
export const identPart = (c: string | undefined) => identStart(c) || (c !== undefined && /[0-9$]/.test(c));
/** Keywords are ASCII, and PostgreSQL folds only ASCII: `ſelect` is an identifier, never SELECT. */
export const upper = (word: string) => word.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
/**
 * Past the quote that continues a string closed just before `from`, or -1. `'a'<newline>'b'` is one
 * string: between the two, spaces and `--` comments with at least one line break. A continued
 * E-string keeps its backslash escapes, so the continuation has to be read as part of it.
 */
export function continuation(sql: string, from: number): number {
  let j = from;
  let newline = false;
  for (;;) {
    const c = sql[j];
    if (c === " " || c === "\t" || c === "\f" || c === "\v") j++;
    else if (c === "\n" || c === "\r") {
      newline = true;
      j++;
    } else if (c === "-" && sql[j + 1] === "-") {
      while (j < sql.length && sql[j] !== "\n" && sql[j] !== "\r") j++;
    } else return c === "'" && newline ? j + 1 : -1;
  }
}

/**
 * Where the code goes on after `from`: past white space and comments, which PostgreSQL allows
 * between a function's name and its `(` (`pg_terminate_backend /* x *\/ (1)`).
 */
function nextCode(sql: string, from: number): number {
  let j = from;
  while (j < sql.length) {
    const c = sql[j];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v") j++;
    else if (c === "-" && sql[j + 1] === "-") {
      while (j < sql.length && sql[j] !== "\n" && sql[j] !== "\r") j++;
    } else if (c === "/" && sql[j + 1] === "*") {
      let depth = 1;
      j += 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
        } else j++;
      }
    } else break;
  }
  return j;
}

/** The `$tag$` that opens a dollar quote at `i` (`$$` included), or null. */
export function dollarTag(sql: string, i: number): string | null {
  if (sql[i] !== "$") return null;
  let j = i + 1;
  if (identStart(sql[j])) while (identPart(sql[j]) && sql[j] !== "$") j++;
  return sql[j] === "$" ? sql.slice(i, j + 1) : null;
}

export interface Lexed {
  /** The statement's words, upper case. */
  words: string[];
  /**
   * The names called as functions: each identifier right before a `(`, upper case, the quoted ones
   * (`"pg_terminate_backend"(1)`) included, which `words` leaves out so a column named "delete" stays a value.
   */
  calls: string[];
  /** Why the text could not be read with certainty (an unterminated quote or comment, a NUL), or null. */
  unclear: string | null;
}

/**
 * The statement's words, with what is not code removed: comments (`--` to a line break, nested
 * `/* *\/`), string literals (`'…'`, `E'…'` with backslash escapes, and `U&'…'`, `B'…'`, `X'…'`,
 * `N'…'`, which lex as plain strings), quoted identifiers (`"…"`) and dollar-quoted bodies
 * (`$tag$…$tag$`). A `'delete'` in a WHERE is a value, not a command.
 *
 * It follows PostgreSQL's lexer with `standard_conforming_strings` on, which the worker sets on every
 * transaction (postgres.ts). Where the two could part ways, it gives up instead of guessing: text it
 * cannot place is `unclear`, and classify() calls the statement destructive.
 */
export function lex(sql: string): Lexed {
  const words: string[] = [];
  const calls: string[] = [];
  const n = sql.length;
  const unclear = (why: string): Lexed => ({ words, calls, unclear: why });
  /** Past the quote that closes a literal opened before `from`, or -1 when nothing closes it. */
  const closeQuote = (from: number, quote: "'" | '"', backslashes: boolean): number => {
    let j = from;
    for (;;) {
      while (j < n) {
        if (backslashes && sql[j] === "\\") j += 2;
        else if (sql[j] === quote && sql[j + 1] === quote) j += 2;
        else if (sql[j] === quote) break;
        else j++;
      }
      if (j >= n) return -1;
      const continued = quote === "'" ? continuation(sql, j + 1) : -1;
      if (continued === -1) return j + 1;
      j = continued;
    }
  };
  let i = 0;
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    // The wire protocol ends the text at a NUL: the server would read less than this function did.
    if (c === "\0") return unclear("a NUL character");
    if (c === "-" && next === "-") {
      while (i < n && sql[i] !== "\n" && sql[i] !== "\r") i++;
    } else if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth > 0) return unclear("an unterminated comment");
    } else if (c === "'" || ((c === "E" || c === "e") && next === "'")) {
      // Identifiers are read whole below, so this E starts a token: in `tE'…'` the E is the identifier's.
      const end = closeQuote(i + (c === "'" ? 1 : 2), "'", c !== "'");
      if (end === -1) return unclear("an unterminated string");
      i = end;
    } else if (c === '"') {
      // U&"…" spells an identifier with escapes (and UESCAPE can change the escape character): it could
      // name any function, so it is not read.
      if (sql[i - 1] === "&" && (sql[i - 2] === "U" || sql[i - 2] === "u")) return unclear("a Unicode-escaped identifier");
      const end = closeQuote(i + 1, '"', false);
      if (end === -1) return unclear("an unterminated quoted identifier");
      if (sql[nextCode(sql, end)] === "(") calls.push(upper(sql.slice(i + 1, end - 1).replace(/""/g, '"')));
      i = end;
    } else if (c === "$" && dollarTag(sql, i)) {
      // Not after an identifier (`a$b$` is one identifier), which the branch below reads whole.
      const tag = dollarTag(sql, i)!;
      const end = sql.indexOf(tag, i + tag.length);
      if (end === -1) return unclear("an unterminated dollar quote");
      i = end + tag.length;
    } else if (identStart(c)) {
      const start = i;
      while (i < n && identPart(sql[i])) i++;
      const word = upper(sql.slice(start, i));
      words.push(word);
      if (sql[nextCode(sql, i)] === "(") calls.push(word);
    } else {
      i++;
    }
  }
  return { words, calls, unclear: null };
}

/** The statement's words, upper case (see lex). */
export const wordsOf = (sql: string): string[] => lex(sql).words;

export function classify(sql: string): Classification {
  const { words, calls, unclear } = lex(sql);
  const verb = words[0] ?? null;
  // Fails closed: text the lexer could not place may hide a word that changes data.
  if (unclear) return { kind: "destructive", verb, reasons: [`${unclear}, so the statement could not be read with certainty`] };
  if (verb === null) return { kind: "read", verb, reasons: [] };
  const reasons = [
    ...new Set([
      ...words.filter((word) => DESTRUCTIVE_WORDS.has(word)),
      ...calls.filter(isServerFunction).map((name) => `${name.toLowerCase()}()`),
    ]),
  ];
  if (reasons.length) return { kind: "destructive", verb, reasons };
  if (READ_VERBS.has(verb)) return { kind: "read", verb, reasons: [] };
  if (verb === "CREATE") {
    const object = words[1] ?? "";
    if (CREATE_OBJECTS.has(object)) return { kind: "write", verb, reasons: [] };
    return { kind: "destructive", verb, reasons: [`CREATE ${object}`.trim()] };
  }
  if (WRITE_VERBS.has(verb)) return { kind: "write", verb, reasons: [] };
  return { kind: "destructive", verb, reasons: [verb] };
}
