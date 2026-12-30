/**
 * A session's query text (`pg_stat_activity.query`) without the values it carries, for the health
 * check (health.ts). What is left are the statement's words, its table and column names and its
 * placeholders; every literal becomes `?`:
 *
 *   strings   '…', E'…', B'…', X'…', N'…', $tag$…$tag$
 *   numbers   12, 1.5e3, 0xFF
 *
 * Comments are dropped: tracing libraries write identifiers in them. A statement that is not one of
 * the data ones (SELECT, INSERT, UPDATE, DELETE, MERGE, WITH, VALUES, TABLE) is only its verb
 * (`ALTER …`): utility statements carry passwords and options.
 *
 * The server cuts the text at `track_activity_query_size` bytes, 1 kB by default, anywhere: a literal,
 * a comment or a quoted name left open at the end is replaced by `…` from where it opens. The text is
 * read by the rules of classify.ts (PostgreSQL's lexer, `standard_conforming_strings` on). The session
 * it belongs to may run with other rules, so where the two could part ways, or for a first word that
 * is no command, there is no text at all (null). The same for a white space that PostgreSQL does not read as one in every
 * version: past ASCII it is part of a name, and a vertical tab is a space only from 16.
 */
import { continuation, dollarTag, identPart, identStart, upper } from "./classify";

/** The most characters of masked text one session shows. */
export const MASKED_MAX = 1_000;

const CUT = "…";
/** The statements shown whole, without their values. */
const DATA_VERBS = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "WITH", "VALUES", "TABLE"]);
/** The statements shown as their verb alone. */
const UTILITY_VERBS = new Set([
  "ABORT", "ALTER", "ANALYZE", "BEGIN", "CALL", "CHECKPOINT", "CLOSE", "CLUSTER", "COMMENT", "COMMIT", "COPY", "CREATE", "DEALLOCATE", "DECLARE",
  "DISCARD", "DO", "DROP", "END", "EXECUTE", "EXPLAIN", "FETCH", "GRANT", "IMPORT", "LISTEN", "LOAD", "LOCK", "MOVE", "NOTIFY", "PREPARE", "REASSIGN",
  "REFRESH", "REINDEX", "RELEASE", "RESET", "REVOKE", "ROLLBACK", "SAVEPOINT", "SECURITY", "SET", "SHOW", "START", "TRUNCATE", "UNLISTEN", "VACUUM",
]);
/** The letters that open a literal right before its quote. `U&'…'` can change its own escape character: not read. */
const STRING_PREFIXES = new Set(["E", "B", "X", "N"]);
const SPACE = /[ \t\n\r\f]/;
/** White space for JavaScript that is not SPACE: outside a literal or a quoted name, the text is not read. */
const OTHER_SPACE = /[^\S \t\n\r\f]/;
const DIGIT = /[0-9]/;

/** One statement of the text: its first word, and its text without values. */
interface Statement {
  verb: string | null;
  text: string;
}

/**
 * Past the end of a string whose content starts at `from`; past the whole text when nothing closes it; null when its end depends
 * on the session's settings (a backslash before a quote) or on the version (a vertical tab before its next part).
 */
function closeString(sql: string, from: number, backslashes: boolean): number | null {
  let i = from;
  for (;;) {
    if (i >= sql.length) return sql.length + 1;
    const c = sql[i];
    if (c === "\\") {
      if (backslashes) i += 2;
      else if (sql[i + 1] === "'") return null;
      else i++;
    } else if (c !== "'") i++;
    else if (sql[i + 1] === "'") i += 2;
    else {
      const continued = continuation(sql, i + 1);
      if (continued === -1) return i + 1;
      if (OTHER_SPACE.test(sql.slice(i + 1, continued))) return null;
      i = continued;
    }
  }
}

/** Past the end of the (nested) comment that opens at `from`, or past the text when nothing closes it. */
function closeComment(sql: string, from: number): number {
  let depth = 0;
  let i = from;
  while (i < sql.length) {
    if (sql[i] === "/" && sql[i + 1] === "*") {
      depth++;
      i += 2;
    } else if (sql[i] === "*" && sql[i + 1] === "/") {
      depth--;
      i += 2;
      if (depth === 0) return i;
    } else i++;
  }
  return sql.length + 1;
}

/** The text's statements without their values, or null when some of it cannot be read with certainty. */
function statementsOf(sql: string): Statement[] | null {
  const statements: Statement[] = [];
  let current: Statement = { verb: null, text: "" };
  const add = (text: string) => (current.text += text);
  const space = () => {
    if (current.text && !current.text.endsWith(" ")) add(" ");
  };
  const end = () => {
    if (current.text.trim()) statements.push({ verb: current.verb, text: current.text.trim() });
    current = { verb: null, text: "" };
  };
  /** The text ends inside what opens here. */
  const cut = () => {
    add(CUT);
    end();
    return statements;
  };

  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === "\0" || OTHER_SPACE.test(c)) return null;
    if (SPACE.test(c)) {
      space();
      i++;
    } else if (c === "-" && next === "-") {
      space();
      while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
    } else if (c === "/" && next === "*") {
      space();
      i = closeComment(sql, i);
      if (i > sql.length) return cut();
    } else if (c === "'") {
      const close = closeString(sql, i + 1, false);
      if (close === null) return null;
      if (close > sql.length) return cut();
      add("?");
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      while (j < sql.length && (sql[j] !== '"' || sql[j + 1] === '"')) j += sql[j] === '"' ? 2 : 1;
      if (j >= sql.length) return cut();
      add(sql.slice(i, j + 1));
      i = j + 1;
    } else if (c === "$") {
      const tag = dollarTag(sql, i);
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        if (close === -1) return cut();
        add("?");
        i = close + tag.length;
      } else if (next !== undefined && DIGIT.test(next)) {
        // A placeholder: `$1` says nothing of its value.
        let j = i + 1;
        while (j < sql.length && DIGIT.test(sql[j]!)) j++;
        add(sql.slice(i, j));
        i = j;
      } else {
        // Only the opening tag of a dollar quote starts this way, and the cut may have left half of one.
        let j = i + 1;
        while (j < sql.length && identPart(sql[j])) j++;
        return j >= sql.length ? cut() : null;
      }
    } else if (DIGIT.test(c) || (c === "." && next !== undefined && DIGIT.test(next))) {
      let j = i + 1;
      while (j < sql.length && (identPart(sql[j]) || sql[j] === "." || ((sql[j] === "+" || sql[j] === "-") && /[eE]/.test(sql[j - 1]!) && !/^0[xX]/.test(sql.slice(i, i + 2))))) j++;
      add("?");
      i = j;
    } else if (identStart(c)) {
      let j = i + 1;
      while (j < sql.length && identPart(sql[j])) j++;
      const word = sql.slice(i, j);
      if (sql[j] === "'" && STRING_PREFIXES.has(upper(word))) {
        const close = closeString(sql, j + 1, upper(word) === "E");
        if (close === null) return null;
        if (close > sql.length) return cut();
        add("?");
        i = close;
      } else if (upper(word) === "U" && sql[j] === "&" && (sql[j + 1] === "'" || sql[j + 1] === '"')) {
        return null;
      } else {
        // `(SELECT …) UNION …` starts with a parenthesis: the first word is still its verb.
        current.verb ??= upper(word);
        add(word);
        i = j;
      }
    } else if (c === ";") {
      end();
      i++;
    } else {
      add(c);
      i++;
    }
  }
  end();
  return statements;
}

/** The query's text without its values, at most MASKED_MAX characters; null when it cannot be shown. */
export function maskQuery(sql: string): string | null {
  const statements = statementsOf(sql);
  if (!statements?.length) return null;
  const shown: string[] = [];
  for (const { verb, text } of statements) {
    if (verb !== null && DATA_VERBS.has(verb)) shown.push(text);
    else if (verb !== null && UTILITY_VERBS.has(verb)) shown.push(upper(text) === verb ? verb : `${verb} ${CUT}`);
    else return null;
  }
  const masked = shown.join("; ");
  return masked.length > MASKED_MAX ? `${masked.slice(0, MASKED_MAX)}${CUT}` : masked;
}
