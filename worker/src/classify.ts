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
const DESTRUCTIVE_WORDS = new Set(["UPDATE", "DELETE", "DROP", "TRUNCATE", "ALTER", "GRANT", "REVOKE", "MERGE", "REPLACE"]);
/** What a CREATE may make and still only add: a function, trigger, rule or role can change everything after it. */
const CREATE_OBJECTS = new Set(["TABLE", "INDEX", "VIEW", "SCHEMA", "SEQUENCE", "TYPE", "UNIQUE", "TEMP", "TEMPORARY", "UNLOGGED", "MATERIALIZED"]);

/**
 * What PostgreSQL's lexer (`scan.l`) reads as part of an identifier: ASCII letters and `_`, and
 * every character past ASCII, since it takes any byte >= 0x80 (`año`, `tñE` and `x€` are each one
 * identifier); after the first, digits and `$` too. A dollar quote's tag is made the same way, less `$`.
 */
const identStart = (c: string | undefined) => c !== undefined && (/[A-Za-z_]/.test(c) || c.charCodeAt(0) >= 0x80);
const identPart = (c: string | undefined) => identStart(c) || (c !== undefined && /[0-9$]/.test(c));
/** Keywords are ASCII, and PostgreSQL folds only ASCII: `ſelect` is an identifier, never SELECT. */
const upper = (word: string) => word.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
/**
 * Past the quote that continues a string closed just before `from`, or -1. `'a'<newline>'b'` is one
 * string: between the two, spaces and `--` comments with at least one line break. A continued
 * E-string keeps its backslash escapes, so the continuation has to be read as part of it.
 */
function continuation(sql: string, from: number): number {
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

/** The `$tag$` that opens a dollar quote at `i` (`$$` included), or null. */
function dollarTag(sql: string, i: number): string | null {
  if (sql[i] !== "$") return null;
  let j = i + 1;
  if (identStart(sql[j])) while (identPart(sql[j]) && sql[j] !== "$") j++;
  return sql[j] === "$" ? sql.slice(i, j + 1) : null;
}

export interface Lexed {
  /** The statement's words, upper case. */
  words: string[];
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
  const n = sql.length;
  const unclear = (why: string): Lexed => ({ words, unclear: why });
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
      const end = closeQuote(i + 1, '"', false);
      if (end === -1) return unclear("an unterminated quoted identifier");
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
      words.push(upper(sql.slice(start, i)));
    } else {
      i++;
    }
  }
  return { words, unclear: null };
}

/** The statement's words, upper case (see lex). */
export const wordsOf = (sql: string): string[] => lex(sql).words;

export function classify(sql: string): Classification {
  const { words, unclear } = lex(sql);
  const verb = words[0] ?? null;
  // Fails closed: text the lexer could not place may hide a word that changes data.
  if (unclear) return { kind: "destructive", verb, reasons: [`${unclear}, so the statement could not be read with certainty`] };
  if (verb === null) return { kind: "read", verb, reasons: [] };
  const reasons = [...new Set(words.filter((word) => DESTRUCTIVE_WORDS.has(word)))];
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
