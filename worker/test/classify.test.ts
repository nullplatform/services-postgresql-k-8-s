import { describe, expect, test } from "bun:test";
import { classify, wordsOf } from "../src/classify";

describe("classify", () => {
  test.each([
    ["select * from tasks", "read"],
    ["select replace('a','a','b')", "read"],
    ["  (select 1)", "read"],
    ["with t as (select 1) select * from t", "read"],
    ["explain select * from tasks", "read"],
    ["show search_path", "read"],
    ["", "read"],
    ["-- only a comment", "read"],
    ["insert into tasks (title) values ('a')", "write"],
    ["INSERT INTO tasks (title) SELECT title FROM tasks", "write"],
    ["create table notes (id int)", "write"],
    ["create unique index on tasks (title)", "write"],
    ["create temp table x (id int)", "write"],
    ["update tasks set title = 'x'", "destructive"],
    ["delete from tasks where id = 1", "destructive"],
    ["drop table tasks", "destructive"],
    ["truncate tasks", "destructive"],
    ["alter table tasks add column x int", "destructive"],
    ["grant select on tasks to someone", "destructive"],
    ["with gone as (delete from tasks returning *) select * from gone", "destructive"],
    ["insert into tasks (id, title) values (1, 'a') on conflict (id) do update set title = 'b'", "destructive"],
    ["create or replace view v as select 1", "destructive"],
    ["create or replace function f() returns int as $$ select 1 $$ language sql", "destructive"],
    ["create function f() returns int as $$ select 1 $$ language sql", "destructive"],
    ["create trigger t after insert on tasks for each row execute function f()", "destructive"],
    ["do $$ begin perform 1; end $$", "destructive"],
    ["vacuum tasks", "destructive"],
    ["copy tasks from '/tmp/x'", "destructive"],
    ["call cleanup()", "destructive"],
  ])("%s → %s", (sql, kind) => {
    expect(classify(sql).kind).toBe(kind as never);
  });

  test("words inside strings, quoted identifiers, comments and dollar quotes do not count", () => {
    expect(classify("select * from tasks where status = 'delete' -- drop it").kind).toBe("read");
    expect(classify(`select "update" from tasks /* truncate /* nested */ still comment */`).kind).toBe("read");
    expect(classify("select $body$ drop table tasks $body$").kind).toBe("read");
    expect(classify("select E'it\\'s update' as x").kind).toBe("read");
    expect(classify("insert into notes (body) values ('please delete me')").kind).toBe("write");
  });

  test("reports the verb and the words that made it destructive", () => {
    expect(classify("Delete from tasks")).toEqual({ kind: "destructive", verb: "DELETE", reasons: ["DELETE"] });
    expect(classify("insert into t values (1) on conflict do update set x = 1")).toEqual({ kind: "destructive", verb: "INSERT", reasons: ["UPDATE"] });
    expect(classify("create role admin")).toEqual({ kind: "destructive", verb: "CREATE", reasons: ["CREATE ROLE"] });
  });

  test("wordsOf keeps identifiers with digits and dollar signs whole", () => {
    expect(wordsOf("select a1, b$2 from t")).toEqual(["SELECT", "A1", "B$2", "FROM", "T"]);
  });

  // PostgreSQL 16 runs each DELETE below (with standard_conforming_strings on, as the worker sets it):
  // the lexer has to read characters past ASCII and end a `--` comment at a carriage return too.
  test.each([
    ["dollar quote after a non-ASCII identifier character", "select 1 as tñ$x$; delete from tasks --$x$"],
    ["E-string after a non-ASCII identifier character", "select ñE'\\'; delete from tasks -- '"],
    ["dollar tag with a non-ASCII character", "select $ñ$'$ñ$; delete from tasks --'"],
    ["`--` comment ended by a carriage return", "select 1 --x\r; delete from tasks"],
    ["E-string continued on the next line, which keeps its escapes", "select E'a'\n'\\' , '; delete from tasks -- '"],
    ["U&'' string, where a backslash does not escape the quote", "select U&'\\' UESCAPE '!'; delete from tasks -- '"],
    ["nested comment", "select 1 /* a /* b */ c */; delete from tasks"],
  ])("sees the destructive clause past a %s", (_name, sql) => {
    expect(classify(sql)).toMatchObject({ kind: "destructive", reasons: expect.arrayContaining(["DELETE"]) });
  });

  test("reads non-ASCII identifiers as PostgreSQL does: whole, and never as keywords", () => {
    expect(wordsOf("select año, tñE'x' from tabla_ñ")).toEqual(["SELECT", "AñO", "TñE", "FROM", "TABLA_ñ"]);
    expect(classify("select año from tabla_ñ where nombre = 'josé'").kind).toBe("read");
    expect(classify("insert into año (x) values ('x')").kind).toBe("write");
    expect(classify("update año set x = 1").kind).toBe("destructive");
    // Only ASCII folds: `ſelect` is an identifier to PostgreSQL, not SELECT.
    expect(classify("ſelect 1").verb).toBe("ſELECT");
    expect(classify("select $ñ$ drop table tasks $ñ$, U&'d\\0065lete', E'a'\n'b'").kind).toBe("read");
  });

  // A read-only transaction still lets `select pg_terminate_backend(pid)` close the application's
  // connections, since the worker connects as the link's user and a role may end its own backends.
  test.each([
    ["select pg_terminate_backend(pid) from pg_stat_activity where usename = current_user", "pg_terminate_backend()"],
    ["select pg_catalog.pg_cancel_backend(123)", "pg_cancel_backend()"],
    ['select "pg_terminate_backend"(123)', "pg_terminate_backend()"],
    ["select pg_terminate_backend /* a comment */ (123)", "pg_terminate_backend()"],
    ["select pg_terminate_backend\n  -- a line comment\n  (123)", "pg_terminate_backend()"],
    ["SELECT PG_TERMINATE_BACKEND(123)", "pg_terminate_backend()"],
    ["explain analyze select pg_terminate_backend(123)", "pg_terminate_backend()"],
    ["select * from pg_stat_activity, lateral pg_terminate_backend(pid) as killed", "pg_terminate_backend()"],
    ["select pg_advisory_lock(42)", "pg_advisory_lock()"],
    ["select pg_try_advisory_xact_lock(42)", "pg_try_advisory_xact_lock()"],
    ["select set_config('statement_timeout', '0', false)", "set_config()"],
    ["select pg_notify('jobs', 'run')", "pg_notify()"],
    ["select * from dblink('host=other', 'select 1') as t(x int)", "dblink()"],
    ["select lo_import('/etc/passwd')", "lo_import()"],
    ["select pg_read_file('postgresql.conf')", "pg_read_file()"],
    ["select pg_ls_dir('.')", "pg_ls_dir()"],
    ["select pg_stat_reset()", "pg_stat_reset()"],
    ["select pg_reload_conf()", "pg_reload_conf()"],
    // SQL given as a string runs where the lexer cannot see it.
    ["select query_to_xml('select pg_terminate_backend(1)', true, true, '')", "query_to_xml()"],
    ["select * from ts_stat('select to_tsvector(body) from notes')", "ts_stat()"],
    ["select ts_rewrite('a & b'::tsquery, 'select target, substitute from aliases')", "ts_rewrite()"],
  ])("a call that acts on the server or other sessions is destructive: %s", (sql, reason) => {
    expect(classify(sql)).toMatchObject({ kind: "destructive", reasons: expect.arrayContaining([reason]) });
  });

  test("a server function's name that is not called stays a read", () => {
    expect(classify("select pg_terminate_backend from events").kind).toBe("read");
    expect(classify("select 'pg_terminate_backend(1)' as text").kind).toBe("read");
    expect(classify("select lo_status, pg_read_count from jobs where dblink = 'x'").kind).toBe("read");
    expect(classify('select "pg_terminate_backend" from events').kind).toBe("read");
    expect(classify("select now(), count(*), current_setting('search_path') from tasks").kind).toBe("read");
  });

  test("a Unicode-escaped identifier could name any function, so it fails closed", () => {
    expect(classify('select U&"\\0070g_terminate_backend"(1)')).toEqual({
      kind: "destructive",
      verb: "SELECT",
      reasons: ["a Unicode-escaped identifier, so the statement could not be read with certainty"],
    });
    // A U& string is still a value.
    expect(classify("select U&'d\\0065lete'").kind).toBe("read");
  });

  test.each([
    ["select 'abc", "an unterminated string"],
    ["select E'abc\\'", "an unterminated string"],
    ['select "abc', "an unterminated quoted identifier"],
    ["select $x$ abc", "an unterminated dollar quote"],
    ["select 1 /* a /* b */", "an unterminated comment"],
    ["select 1\0; delete from t", "a NUL character"],
  ])("fails closed on text it cannot place: %s", (sql, why) => {
    expect(classify(sql)).toEqual({ kind: "destructive", verb: "SELECT", reasons: [`${why}, so the statement could not be read with certainty`] });
  });
});
