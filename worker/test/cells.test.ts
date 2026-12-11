import { describe, expect, test } from "bun:test";
import pg from "pg";
import { CELL_MAX, builtinTypeName, cellOf, characters, compactJson, cut, readCell, typeNameOf } from "../src/cells";

const { BOOL, BYTEA, DATE, FLOAT4, FLOAT8, INT2, INT4, INT8, JSON: JSON_TYPE, JSONB, NUMERIC, TEXT, TIMESTAMP, TIMESTAMPTZ, UUID } = pg.types.builtins;
const INT4_ARRAY = 1007;

describe("cells: what PostgreSQL's text becomes", () => {
  test("SQL NULL is null, whatever the type", () => {
    for (const typeId of [BOOL, INT4, FLOAT8, NUMERIC, TEXT, JSONB, BYTEA, INT4_ARRAY, 999_999]) expect(cellOf(typeId, null)).toBeNull();
  });

  test("booleans are booleans", () => {
    expect(cellOf(BOOL, "t")).toBe(true);
    expect(cellOf(BOOL, "f")).toBe(false);
  });

  test("int2, int4, float4 and float8 are numbers", () => {
    expect(cellOf(INT2, "-32768")).toBe(-32768);
    expect(cellOf(INT4, "2147483647")).toBe(2147483647);
    expect(cellOf(INT4, "0")).toBe(0);
    expect(cellOf(FLOAT4, "1.5")).toBe(1.5);
    expect(cellOf(FLOAT8, "0.1")).toBe(0.1);
    expect(cellOf(FLOAT8, "1e+300")).toBe(1e300);
    expect(cellOf(FLOAT8, "-0")).toBe(-0);
  });

  test("floats JSON has no number for stay as PostgreSQL's text", () => {
    expect(cellOf(FLOAT8, "NaN")).toBe("NaN");
    expect(cellOf(FLOAT8, "Infinity")).toBe("Infinity");
    expect(cellOf(FLOAT4, "-Infinity")).toBe("-Infinity");
  });

  test("int8 and numeric stay text: no digit is lost", () => {
    expect(cellOf(INT8, "9007199254740993")).toBe("9007199254740993");
    expect(cellOf(INT8, "-9223372036854775808")).toBe("-9223372036854775808");
    expect(cellOf(NUMERIC, "12345678901234567890.123456789")).toBe("12345678901234567890.123456789");
    expect(cellOf(NUMERIC, "1.10")).toBe("1.10");
    expect(cellOf(NUMERIC, "NaN")).toBe("NaN");
  });

  test("dates, timestamps, bytea, arrays, uuids and unknown types are the text PostgreSQL sent", () => {
    expect(cellOf(DATE, "2024-02-29")).toBe("2024-02-29");
    expect(cellOf(TIMESTAMPTZ, "2024-02-29 12:00:00+00")).toBe("2024-02-29 12:00:00+00");
    expect(cellOf(TIMESTAMP, "infinity")).toBe("infinity");
    expect(cellOf(BYTEA, "\\xdeadbeef")).toBe("\\xdeadbeef");
    expect(cellOf(INT4_ARRAY, "{1,2,NULL}")).toBe("{1,2,NULL}");
    expect(cellOf(UUID, "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11")).toBe("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11");
    expect(cellOf(999_999, "(1,2)")).toBe("(1,2)");
    // A text that reads like a boolean or a number is still a text.
    expect(cellOf(TEXT, "t")).toBe("t");
    expect(cellOf(TEXT, "42")).toBe("42");
  });

  test("json and jsonb lose the whitespace between tokens and nothing else", () => {
    expect(cellOf(JSONB, '{"a": 1, "b": [1, 2], "c": {"d": null}}')).toBe('{"a":1,"b":[1,2],"c":{"d":null}}');
    // json keeps what was written: spacing, key order, duplicate keys, the digits of a number.
    expect(cellOf(JSON_TYPE, '{ "big" : 12345678901234567890.10 ,\n\t"big": 1e400, "z": 1, "a": 2 }')).toBe('{"big":12345678901234567890.10,"big":1e400,"z":1,"a":2}');
    expect(cellOf(JSONB, '"just a string"')).toBe('"just a string"');
    expect(cellOf(JSONB, "null")).toBe("null");
  });

  test("whitespace, quotes and escapes inside a JSON string are kept", () => {
    expect(compactJson('{"k y": "a  b\\t\\" : , c \\\\", "n": [ "x y" , " " ]}')).toBe('{"k y":"a  b\\t\\" : , c \\\\","n":["x y"," "]}');
    // A string that ends in an escaped backslash closes where it should.
    expect(compactJson('["a\\\\", "b c" ]')).toBe('["a\\\\","b c"]');
  });

  test("a text longer than 2000 characters is cut to 2000 and ends with …", () => {
    expect(CELL_MAX).toBe(2000);
    expect(cut("x".repeat(2000))).toBe("x".repeat(2000));
    expect(cut("x".repeat(2001))).toBe(`${"x".repeat(2000)}…`);
    expect(cellOf(TEXT, "y".repeat(50_000))).toBe(`${"y".repeat(2000)}…`);
    expect(cellOf(NUMERIC, "9".repeat(3000))).toBe(`${"9".repeat(2000)}…`);
    expect(cellOf(BYTEA, `\\x${"ab".repeat(4000)}`)).toHaveLength(2001);
  });

  test("a cut cell comes with the whole text's length, in characters as PostgreSQL counts them", () => {
    expect(readCell(TEXT, "ab".repeat(1500))).toEqual({ cell: `${"ab".repeat(1000)}…`, length: 3000 });
    expect(readCell(BYTEA, `\\x${"ab".repeat(4000)}`).length).toBe(8002);
    // An emoji is two UTF-16 units and one character: `length()` in SQL says 2500 for this text.
    expect(characters("😀".repeat(2500))).toBe(2500);
    expect(readCell(TEXT, "😀".repeat(2500))).toEqual({ cell: `${"😀".repeat(1000)}…`, length: 2500 });
    expect(characters("a\ud83dz")).toBe(3);
  });

  test("a cell that is whole has no length beside it", () => {
    for (const read of [readCell(TEXT, "x".repeat(2000)), readCell(TEXT, ""), readCell(TEXT, null), readCell(INT4, "7"), readCell(JSONB, '{"a": 1}')]) expect("length" in read).toBe(false);
  });

  test("a cut JSON document's length is the compacted document's", () => {
    const document = `[${Array.from({ length: 3000 }, (_, i) => i % 10).join(", ")}]`;
    expect(readCell(JSONB, document).length).toBe(`[${Array.from({ length: 3000 }, (_, i) => i % 10).join(",")}]`.length);
  });

  test("the cut never splits a surrogate pair", () => {
    const text = `${"x".repeat(1999)}😀tail`;
    expect(cut(text)).toBe(`${"x".repeat(1999)}…`);
    expect(cut(`${"x".repeat(1998)}😀tail`)).toBe(`${"x".repeat(1998)}😀…`);
  });

  test("a long JSON document is compacted first, then cut", () => {
    const document = `[${Array.from({ length: 3000 }, (_, i) => i % 10).join(", ")}]`;
    const cell = cellOf(JSONB, document) as string;
    expect(cell).toHaveLength(2001);
    expect(cell.startsWith("[0,1,2,3,4,5,6,7,8,9,0,1")).toBe(true);
    expect(cell.endsWith("…")).toBe(true);
    // Short of the cap after compacting: whole.
    const short = `[${Array.from({ length: 900 }, () => 1).join(",   ")}]`;
    expect(short.length).toBeGreaterThan(CELL_MAX);
    expect(cellOf(JSONB, short)).toBe(`[${Array.from({ length: 900 }, () => 1).join(",")}]`);
  });
});

describe("cells: type names", () => {
  test("built-in types go by their pg_type name", () => {
    expect([INT4, INT8, TEXT, BOOL, NUMERIC, TIMESTAMPTZ, DATE, JSONB, BYTEA, UUID, FLOAT8].map((typeId) => builtinTypeName(typeId))).toEqual(["int4", "int8", "text", "bool", "numeric", "timestamptz", "date", "jsonb", "bytea", "uuid", "float8"]);
    expect(builtinTypeName(INT4_ARRAY)).toBeUndefined();
  });

  test("a type the worker does not know takes the name the database gave, else its OID", () => {
    const looked = new Map([[INT4_ARRAY, "_int4"]]);
    expect(typeNameOf(INT4, looked)).toBe("int4");
    expect(typeNameOf(INT4_ARRAY, looked)).toBe("_int4");
    expect(typeNameOf(16_999, looked)).toBe("16999");
  });
});
