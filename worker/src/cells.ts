/**
 * What a result's values become on the way out. PostgreSQL sends every value as text (the worker
 * asks for no binary format and parses nothing on the way in); a cell is that text, except where
 * JSON has an exact type for it:
 *
 *   SQL NULL                → null
 *   bool                    → true | false
 *   int2, int4              → number
 *   float4, float8          → number; `NaN`, `Infinity` and `-Infinity` stay text (JSON has no such number)
 *   json, jsonb             → the document, without the whitespace between its tokens
 *   everything else         → PostgreSQL's text: int8 and numeric (no precision is lost), dates and
 *                             timestamps, bytea (`\x…`, the transaction sets `bytea_output` to hex),
 *                             arrays (`{1,2}`), uuid, intervals, ranges, enums, …
 *
 * A text longer than CELL_MAX characters is cut there and ends with `…`. The whole text's length is
 * not lost with it: `readCell` gives it beside the cell, and the answer lists it (`cut_cells`).
 */
import pg from "pg";

export type Cell = string | number | boolean | null;

/** The longest text a cell carries, in characters (UTF-16 code units, as `String.length` counts). */
export const CELL_MAX = 2000;
export const CUT_MARK = "…";

const { BOOL, INT2, INT4, FLOAT4, FLOAT8, JSON: JSON_TYPE, JSONB } = pg.types.builtins;

/** `text` cut to CELL_MAX characters, never through the middle of a surrogate pair. */
export function cut(text: string): string {
  if (text.length <= CELL_MAX) return text;
  const last = text.charCodeAt(CELL_MAX - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? CELL_MAX - 1 : CELL_MAX;
  return text.slice(0, end) + CUT_MARK;
}

/** A text's length in characters (Unicode code points), as PostgreSQL's `length()` counts a `text`. */
export function characters(text: string): number {
  let count = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    const unit = text.charCodeAt(i);
    // A surrogate pair is two units and one character.
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        count--;
        i++;
      }
    }
  }
  return count;
}

/**
 * A JSON text without the whitespace between its tokens; strings are copied as they are, so no
 * number is re-read and nothing is reordered. Stops once it has more than `enough` characters:
 * the caller cuts there anyway.
 */
export function compactJson(text: string, enough = Infinity): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length && out.length <= enough; i++) {
    const char = text[i]!;
    if (inString) {
      out += char;
      // An escape: the next character belongs to it, a quote included.
      if (char === "\\") out += text[++i] ?? "";
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char !== " " && char !== "\n" && char !== "\t" && char !== "\r") {
      out += char;
    }
  }
  return out;
}

/** A value as its cell, and, when the cell is a cut text, how long the whole text is. */
export interface ReadCell {
  cell: Cell;
  /**
   * Only for a text that was cut: the length in characters (`characters`) of the text the cell
   * would have carried whole. For `json` and `jsonb` that is the compacted document.
   */
  length?: number;
}

const textCell = (whole: string): ReadCell => (whole.length <= CELL_MAX ? { cell: whole } : { cell: cut(whole), length: characters(whole) });

/** The cell for one value of a column of type `typeId`, from the text PostgreSQL sent (null for SQL NULL), with what a cut left out. */
export function readCell(typeId: number, raw: string | null): ReadCell {
  if (raw === null) return { cell: null };
  switch (typeId) {
    case BOOL:
      return { cell: raw === "t" };
    case INT2:
    case INT4:
      return { cell: Number(raw) };
    case FLOAT4:
    case FLOAT8: {
      const number = Number(raw);
      return { cell: Number.isFinite(number) ? number : raw };
    }
    case JSON_TYPE:
    case JSONB: {
      // Compacted only as far as the cut needs; a document that is cut is compacted whole, once, to count it.
      const head = compactJson(raw, CELL_MAX);
      return head.length <= CELL_MAX ? { cell: head } : { cell: cut(head), length: characters(compactJson(raw)) };
    }
    default:
      return textCell(raw);
  }
}

/** The cell alone: `readCell` without the length a cut left out. */
export function cellOf(typeId: number, raw: string | null): Cell {
  return readCell(typeId, raw).cell;
}

/** In the driver's list, but gone since PostgreSQL 12, which gave the OID of one of them (210) to another type. */
const REMOVED_TYPES = new Set(["SMGR", "ABSTIME", "RELTIME", "TINTERVAL"]);
/** The built-in types the driver knows by OID, under the names `pg_type.typname` gives them: `int4`, `text`, `timestamptz`, … */
const BUILTIN_TYPE_NAMES = new Map<number, string>(Object.entries(pg.types.builtins).flatMap(([name, oid]) => (typeof oid === "number" && !REMOVED_TYPES.has(name) ? [[oid, name.toLowerCase()] as [number, string]] : [])));

/** The built-in name of a type OID, if it is one the worker knows without asking the database. */
export function builtinTypeName(typeId: number): string | undefined {
  return BUILTIN_TYPE_NAMES.get(typeId);
}

/** A type's name: built-in, else the one the database gave for it (`looked`), else the OID itself. */
export function typeNameOf(typeId: number, looked: ReadonlyMap<number, string>): string {
  return BUILTIN_TYPE_NAMES.get(typeId) ?? looked.get(typeId) ?? String(typeId);
}
