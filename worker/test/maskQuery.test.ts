import { describe, expect, test } from "bun:test";
import { MASKED_MAX, maskQuery } from "../src/maskQuery";

// A session's query without the values it carries (maskQuery.ts).

describe("maskQuery", () => {
  const cases: Array<[string, string, string | null]> = [
    ["strings", "SELECT * FROM users WHERE email = 'a@b.c'", "SELECT * FROM users WHERE email = ?"],
    ["a doubled quote", "SELECT 'it''s', 'x'", "SELECT ?, ?"],
    ["an escaped quote in E''", "SELECT E'it\\'s secret', 1", "SELECT ?, ?"],
    ["bit, hex and national strings", "SELECT B'01', X'ff', n'a'", "SELECT ?, ?, ?"],
    ["a string continued on the next line", "SELECT 'one'\n  'two' FROM t", "SELECT ? FROM t"],
    ["dollar quotes, with and without a tag", "SELECT $$secret$$, $a$ $$ secret $a$ FROM t", "SELECT ?, ? FROM t"],
    ["numbers", "SELECT 12, 1.5e-3, .5, 0xFF, 1_000 FROM t2 LIMIT 10", "SELECT ?, ?, ?, ?, ? FROM t2 LIMIT ?"],
    ["a negative number keeps its sign", "SELECT * FROM t WHERE a = -5", "SELECT * FROM t WHERE a = -?"],
    ["placeholders stay", "SELECT * FROM t WHERE a = $1 AND b = $12", "SELECT * FROM t WHERE a = $1 AND b = $12"],
    ["quoted names stay", 'SELECT "Weird ""name" FROM "S"."T 1"', 'SELECT "Weird ""name" FROM "S"."T 1"'],
    ["comments go, nested ones too", "/* trace=secret /* x */ y */ SELECT 1 -- secret\nFROM t", "SELECT ? FROM t"],
    ["spaces are one", "SELECT\n\t a\n FROM   t", "SELECT a FROM t"],
    ["casts and operators", "SELECT a::int, b->>'k' FROM t WHERE c @> '{1}'", "SELECT a::int, b->>? FROM t WHERE c @> ?"],
    ["several statements", "BEGIN; UPDATE t SET a = 1; COMMIT", "BEGIN; UPDATE t SET a = ?; COMMIT"],
    ["a set in parentheses", "(SELECT 1) UNION (SELECT 2)", "(SELECT ?) UNION (SELECT ?)"],
    ["a utility statement is its verb", "ALTER ROLE app WITH PASSWORD 'secret'", "ALTER …"],
    ["so is one with no literal", "create user bob", "CREATE …"],
    ["a word that is no command", "secret stuff", null],
    ["nothing", "  ", null],
    ["a comment alone", "-- secret", null],
    // The server cuts at track_activity_query_size bytes, anywhere.
    ["cut inside a string", "SELECT * FROM t WHERE a = 'secr", "SELECT * FROM t WHERE a = …"],
    ["cut after an escape in E''", "SELECT E'secr\\", "SELECT …"],
    ["cut inside a dollar quote", "SELECT $x$secr", "SELECT …"],
    ["cut inside a dollar quote's tag", "SELECT $secr", "SELECT …"],
    ["cut inside a comment", "SELECT 1 /* secr", "SELECT ? …"],
    ["cut inside a quoted name", 'SELECT "secr', "SELECT …"],
    ["cut inside a number", "SELECT * FROM t WHERE a = 12", "SELECT * FROM t WHERE a = ?"],
    // Where the session's own settings decide how it reads, or the reading is not certain: no text.
    ["a backslash before a quote in a plain string", "SELECT 'a\\' , secret, '", null],
    ["a string that sets its own escape", "SELECT U&'d!0061t' UESCAPE '!'", null],
    ["a zero byte", "SELECT \0 a", null],
    // PostgreSQL reads a no-break space as part of a name: `$x$` right after one opens nothing.
    ["a no-break space before a dollar quote", "SELECT 1 AS \u00a0$x$, 'abc $x$ secret' AS v", null],
    // White space from version 16 on, and an error before.
    ["a vertical tab", "SELECT 1,\v'secret'", null],
    ["a vertical tab between the parts of a string", "SELECT E'a'\v\n'b\\' secret'", null],
    ["white space past ASCII inside a string", "SELECT 'a\u00a0b\v', c", "SELECT ?, c"],
    ["white space past ASCII inside a quoted name", 'SELECT "a\u00a0b"', 'SELECT "a\u00a0b"'],
  ];
  for (const [name, sql, masked] of cases) test(name, () => expect(maskQuery(sql)).toBe(masked));

  test("every white space that JavaScript and PostgreSQL do not share leaves no text", () => {
    const spaces = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((c) => /\s/.test(c));
    const shared = [" ", "\t", "\n", "\r", "\f"];
    expect(spaces.length).toBeGreaterThan(20);
    for (const c of spaces) expect([c.charCodeAt(0), maskQuery(`SELECT a AS ${c}$x$, 'b $x$ secret' FROM t`)]).toEqual([c.charCodeAt(0), shared.includes(c) ? "SELECT a AS ? secret…" : null]);
  });

  test("a query cut at any point never shows a value", () => {
    const sql = `SELECT a, 'secret1' /* secret2 */, E'\\'secret3', $q$secret4$q$, 'x''secret5' FROM t WHERE b = 'secret6' -- secret7\n AND c = 987654`;
    for (let length = 1; length <= sql.length; length++) {
      const masked = maskQuery(sql.slice(0, length));
      // `secr…` cut short is a value too.
      expect(masked ?? "").not.toMatch(/sec|9/);
    }
  });

  test("a long query is cut", () => {
    const masked = maskQuery(`SELECT ${Array.from({ length: 900 }, (_, i) => `column_${"a".repeat(i % 5)}`).join(", ")}`)!;
    expect(masked).toHaveLength(MASKED_MAX + 1);
    expect(masked.endsWith("…")).toBe(true);
  });
});
