import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import net from "node:net";
import pg from "pg";
import { builtinTypeName } from "../src/cells";
import {
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_RESULT_MAX_BYTES,
  DEFAULT_ROW_MAX_BYTES,
  DEFAULT_STATEMENT_TIMEOUT_MS,
  DESCRIBE_MAX_COLUMNS,
  DESCRIBE_MAX_TABLES,
  MIN_TIME_LEFT_MS,
  QueryError,
  type RoleCheckClient,
  checkRole,
  createPostgres,
} from "../src/postgres";
import { asAdmin, db, integration } from "./database";
import { standIn } from "./standIn";

// Against the local database (dev/setup.sh): `shop`, seeded by dev/seed.sql. `db.readOnly` is
// the role the browser connects as; `db.admin` is the superuser, used through `asSuperuser` where
// the point is that the read-only TRANSACTION refuses a write the ROLE would be allowed to make.

const postgres = createPostgres();
/** The worker refuses a superuser role (checkRole); this one lets it run, for the tests above. */
const asSuperuser = createPostgres({ allowSuperuser: true });

const failure = async (work: Promise<unknown>): Promise<QueryError> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof QueryError) return error;
    throw error;
  }
  throw new Error("expected a QueryError");
};

/** What a request must leave untouched. */
const snapshot = async () => {
  const [[customers, orders, tables]] = await asAdmin<[string, string, string]>(
    "SELECT (SELECT count(*) FROM customers), (SELECT count(*) FROM orders), (SELECT count(*) FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'analytics') AND c.relkind IN ('r', 'v'))",
  );
  return { customers: Number(customers), orders: Number(orders), tables: Number(tables) };
};
const SEEDED = { customers: 60, orders: 200, tables: 6 };

/** The connections the worker holds open on the database right now. */
const openConnections = async () => (await asAdmin<[number]>("SELECT count(*)::int4 FROM pg_stat_activity WHERE application_name = 'np-sql-browser'"))[0]![0];

/**
 * The most a countingProxy may have read beyond what the worker took in. Linux grows a loopback
 * connection's buffers as it goes, up to tcp_rmem's 6 MiB to receive and tcp_wmem's 4 MiB to send
 * (Ubuntu's defaults): the worker's receive buffer alone has held more than 4 MiB when the worker
 * stopped. On top of them, the proxy holds a chunk of up to 512 KiB in memory and reads a few more
 * before the worker's connection is gone.
 */
const IN_FLIGHT_MAX_BYTES = 12 * 1_048_576;

/**
 * A TCP proxy in front of the database that counts the bytes it reads from the database for the
 * worker: how a test sees how much the worker let in before it closed the connection. It reads
 * only as fast as the worker does, so the count is what the worker received plus what the two
 * sockets' kernel buffers held. `connecting` runs as the worker connects; `sent` is what the worker wrote.
 */
async function countingProxy(connecting = () => {}) {
  let passed = 0;
  let sent = "";
  const server = net.createServer((worker) => {
    connecting();
    worker.on("data", (chunk: Buffer) => {
      sent += chunk.toString("latin1");
    });
    const database = net.connect(db.readOnly.port, db.readOnly.host);
    const close = () => {
      worker.destroy();
      database.destroy();
    };
    for (const socket of [worker, database]) socket.on("close", close).on("error", close);
    database.on("data", (chunk: Buffer) => {
      passed += chunk.length;
    });
    worker.pipe(database);
    database.pipe(worker);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    connection: { ...db.readOnly, host: "127.0.0.1", port: (server.address() as net.AddressInfo).port },
    passed: () => passed,
    sent: () => sent,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

integration("describe-database", () => {
  test("the user schemas, their tables and views, and every column in order", async () => {
    const described = await postgres.describe(db.readOnly);
    expect(described).toMatchObject({ engine: "postgresql", database: "shop", truncated: false });
    expect(described.schemas.map((schema) => [schema.name, schema.tables.map((table) => `${table.name}:${table.kind}`)])).toEqual([
      ["analytics", ["daily_revenue:table"]],
      ["public", ["customers:table", "order_items:table", "order_totals:view", "orders:table", "products:table"]],
    ]);
    const table = (schema: string, name: string) => described.schemas.find((s) => s.name === schema)!.tables.find((t) => t.name === name)!;
    expect(table("public", "customers").columns).toEqual([
      { name: "id", type: "int4", nullable: false },
      { name: "full_name", type: "text", nullable: false },
      { name: "email", type: "text", nullable: false },
      { name: "phone", type: "text", nullable: true },
      { name: "country", type: "text", nullable: false },
      { name: "is_active", type: "bool", nullable: false },
      { name: "loyalty_points", type: "int4", nullable: false },
      { name: "lifetime_value", type: "numeric", nullable: false },
      { name: "tags", type: "_text", nullable: false },
      { name: "preferences", type: "jsonb", nullable: true },
      { name: "referred_by", type: "int4", nullable: true },
      { name: "signup_date", type: "date", nullable: false },
      { name: "created_at", type: "timestamptz", nullable: false },
    ]);
    expect(table("public", "products").columns.map((column) => column.type)).toEqual(["int4", "text", "text", "text", "numeric", "int4", "int8", "float4", "float8", "bool", "jsonb", "timestamptz"]);
    expect(table("public", "order_items").columns.find((column) => column.name === "discount_pct")).toEqual({ name: "discount_pct", type: "int2", nullable: true });
    expect(table("public", "order_totals").columns.map((column) => `${column.name}:${column.type}`)).toEqual(["order_id:int8", "customer_id:int4", "status:text", "items:int4", "units:int8", "total:numeric"]);
    expect(table("analytics", "daily_revenue").columns.map((column) => column.name)).toEqual(["day", "orders", "revenue", "computed_at"]);
  });

  test("no system schema is listed, for the superuser either", async () => {
    const described = await asSuperuser.describe(db.admin);
    expect(described.schemas.map((schema) => schema.name)).toEqual(["analytics", "public"]);
  });

  test("at most 200 tables and 3000 columns by default", () => {
    expect([DESCRIBE_MAX_TABLES, DESCRIBE_MAX_COLUMNS]).toEqual([200, 3000]);
  });

  test("the table cap cuts the list in order and says so", async () => {
    const described = await createPostgres({ maxTables: 3 }).describe(db.readOnly);
    expect(described.truncated).toBe(true);
    expect(described.schemas.flatMap((schema) => schema.tables.map((table) => `${schema.name}.${table.name}`))).toEqual(["analytics.daily_revenue", "public.customers", "public.order_items"]);
    expect(described.schemas.flatMap((schema) => schema.tables).every((table) => table.columns.length > 0)).toBe(true);
    // Exactly as many tables as the cap is not a cut.
    expect((await createPostgres({ maxTables: 6 }).describe(db.readOnly)).truncated).toBe(false);
  });

  test("the column cap cuts in the same order: the tables after it are listed without columns", async () => {
    const described = await createPostgres({ maxColumns: 10 }).describe(db.readOnly);
    expect(described.truncated).toBe(true);
    const tables = described.schemas.flatMap((schema) => schema.tables.map((table) => [`${schema.name}.${table.name}`, table.columns.length]));
    // daily_revenue has 4 columns; customers, with 13, gets the 6 that are left.
    expect(tables).toEqual([["analytics.daily_revenue", 4], ["public.customers", 6], ["public.order_items", 0], ["public.order_totals", 0], ["public.orders", 0], ["public.products", 0]]);
    expect(described.schemas[1]!.tables[0]!.columns.map((column) => column.name)).toEqual(["id", "full_name", "email", "phone", "country", "is_active"]);
    // 49 columns in all: a cap of exactly that is not a cut.
    expect((await createPostgres({ maxColumns: 49 }).describe(db.readOnly)).truncated).toBe(false);
    expect((await createPostgres({ maxColumns: 48 }).describe(db.readOnly)).truncated).toBe(true);
  });
});

integration("run-query: columns and cells", () => {
  test("every kind of value, by type", async () => {
    const result = await postgres.query(
      db.readOnly,
      `SELECT NULL::text AS nothing, true AS yes, false AS no, 7::int2 AS small, 42::int4 AS n, 9007199254740993::int8 AS big,
              12345678901234567890.123456789::numeric AS exact, 1.5::float4 AS f4, 0.1::float8 AS f8,
              'NaN'::float8 AS nan, 'Infinity'::float8 AS inf, '-Infinity'::float4 AS ninf,
              'hello'::text AS word, DATE '2024-02-29' AS day, TIMESTAMPTZ '2024-02-29 12:00:00+00' AS at, TIMESTAMP '2024-02-29 12:00:00' AS local,
              '{"a": 1,  "b": [1, 2], "c": "x  y"}'::jsonb AS doc, '{ "big": 12345678901234567890 , "s": "a  b" }'::json AS written,
              '\\xdeadbeef'::bytea AS bytes, ARRAY[1, 2, NULL] AS numbers, ARRAY['a', 'b c'] AS words,
              'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid AS id, INTERVAL '1 day 2 hours' AS span`,
      10,
    );
    expect(result.columns.map((column) => `${column.name}:${column.type}`)).toEqual([
      "nothing:text", "yes:bool", "no:bool", "small:int2", "n:int4", "big:int8", "exact:numeric", "f4:float4", "f8:float8", "nan:float8", "inf:float8", "ninf:float4",
      "word:text", "day:date", "at:timestamptz", "local:timestamp", "doc:jsonb", "written:json", "bytes:bytea", "numbers:_int4", "words:_text", "id:uuid", "span:interval",
    ]);
    expect(result.rows).toEqual([
      [
        null, true, false, 7, 42, "9007199254740993", "12345678901234567890.123456789", 1.5, 0.1, "NaN", "Infinity", "-Infinity",
        "hello", "2024-02-29", "2024-02-29 12:00:00+00", "2024-02-29 12:00:00", '{"a":1,"b":[1,2],"c":"x  y"}', '{"big":12345678901234567890,"s":"a  b"}',
        "\\xdeadbeef", "{1,2,NULL}", '{a,"b c"}', "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11", "1 day 02:00:00",
      ],
    ]);
    expect(result).toMatchObject({ row_count: 1, truncated: false, command: "SELECT" });
    expect(result.elapsed_ms).toBeGreaterThanOrEqual(0);
    expect(result.elapsed_ms).toBeLessThan(2000);
  });

  test("a seeded row comes back as it was written, NULLs included", async () => {
    const result = await postgres.query(db.readOnly, "SELECT id, full_name, phone, is_active, lifetime_value, tags, preferences, referred_by, signup_date, created_at FROM customers WHERE id IN (3, 12) ORDER BY id", 200);
    expect(result.rows).toEqual([
      [3, "Noah Becker", "+1-555-1111", true, "412.35", "{}", '{"theme":"dark","language":"fr","marketing_emails":false}', null, "2023-02-17", "2023-02-17 18:51:00+00"],
      [12, "Olivia Tanaka", null, true, "1649.40", "{wholesale,net-30}", null, 2, "2023-05-27", "2023-05-28 22:54:00+00"],
    ]);
  });

  test("rows are lists, so two columns may share a name", async () => {
    const result = await postgres.query(db.readOnly, 'SELECT 1 AS a, 2 AS a, 3 AS "A b"', 10);
    expect(result.columns).toEqual([{ name: "a", type: "int4" }, { name: "a", type: "int4" }, { name: "A b", type: "int4" }]);
    expect(result.rows).toEqual([[1, 2, 3]]);
  });

  test("bytea is hex even when the session says escape", async () => {
    // A role or database default (ALTER ROLE … SET bytea_output) would reach a new session the same way.
    await asAdmin("ALTER ROLE browser_ro SET bytea_output = 'escape'");
    try {
      const result = await postgres.query(db.readOnly, "SELECT 'a\\000b'::bytea", 10);
      expect(result.rows).toEqual([["\\x610062"]]);
    } finally {
      await asAdmin("ALTER ROLE browser_ro RESET bytea_output");
    }
  });

  test("types the worker does not know by OID are named by the database", async () => {
    const result = await postgres.query(db.readOnly, "SELECT current_user AS who, ARRAY[now()] AS times, int4range(1, 5) AS span, 'public.customers'::regclass AS rel", 10);
    expect(result.columns).toEqual([{ name: "who", type: "name" }, { name: "times", type: "_timestamptz" }, { name: "span", type: "int4range" }, { name: "rel", type: "regclass" }]);
    expect(result.rows[0]![0]).toBe("browser_ro");
    expect(result.rows[0]![2]).toBe("[1,5)");
    expect(result.rows[0]![3]).toBe("customers");
  });

  test("the built-in names are the database's own", async () => {
    const rows = await asAdmin<[number, string]>("SELECT oid::int4, typname FROM pg_type WHERE oid < 10000");
    const known = rows.filter(([oid]) => builtinTypeName(oid) !== undefined);
    expect(known.length).toBeGreaterThan(40);
    expect(known.filter(([oid, name]) => builtinTypeName(oid) !== name)).toEqual([]);
  });

  test("a long text is cut to 2000 characters and ends with …; a shorter one is whole", async () => {
    const result = await postgres.query(db.readOnly, "SELECT repeat('x', 2000), repeat('y', 2001), repeat('é', 5000), repeat('9', 3000)::numeric, (SELECT jsonb_agg(i) FROM generate_series(1, 2000) AS i)", 10);
    const [whole, cut, accented, digits, document] = result.rows[0] as string[];
    expect(whole).toBe("x".repeat(2000));
    expect(cut).toBe(`${"y".repeat(2000)}…`);
    expect(accented).toBe(`${"é".repeat(2000)}…`);
    expect(digits).toBe(`${"9".repeat(2000)}…`);
    expect(document).toHaveLength(2001);
    expect(document!.startsWith("[1,2,3,4,5,6,7,8,9,10,11,")).toBe(true);
    expect(document!.endsWith("…")).toBe(true);
  });
});

integration("run-query: the command", () => {
  test("the verb of the command tag", async () => {
    const commandOf = async (sql: string) => (await postgres.query(db.readOnly, sql, 200)).command;
    expect(await commandOf("SELECT 1")).toBe("SELECT");
    expect(await commandOf("VALUES (1), (2)")).toBe("SELECT");
    expect(await commandOf("TABLE analytics.daily_revenue")).toBe("SELECT");
    expect(await commandOf("WITH t AS (SELECT 1) SELECT * FROM t")).toBe("SELECT");
    expect(await commandOf("SHOW server_version")).toBe("SHOW");
    expect(await commandOf("EXPLAIN SELECT * FROM customers")).toBe("EXPLAIN");
    expect(await commandOf("SET LOCAL work_mem = '8MB'")).toBe("SET");
  });

  test("a statement that returns no rows: no columns, no rows, its command", async () => {
    expect(await postgres.query(db.readOnly, "SET LOCAL work_mem = '8MB'", 200)).toMatchObject({ columns: [], rows: [], row_count: 0, truncated: false, command: "SET" });
  });

  test("SHOW and EXPLAIN return rows like a SELECT", async () => {
    const shown = await postgres.query(db.readOnly, "SHOW transaction_read_only", 200);
    expect(shown).toMatchObject({ columns: [{ name: "transaction_read_only", type: "text" }], rows: [["on"]], command: "SHOW" });
    const plan = await postgres.query(db.readOnly, "EXPLAIN SELECT * FROM customers", 200);
    expect(plan.columns).toEqual([{ name: "QUERY PLAN", type: "text" }]);
    expect(String(plan.rows[0]![0])).toStartWith("Seq Scan on customers");
  });

  test("no command when the server sent no tag: a statement stopped at the row limit, or an empty one", async () => {
    expect(await postgres.query(db.readOnly, "SELECT * FROM customers", 5)).toMatchObject({ row_count: 5, truncated: true, command: null });
    expect(await postgres.query(db.readOnly, "-- nothing to run", 5)).toEqual({ columns: [], rows: [], row_count: 0, truncated: false, cut_cells: [], elapsed_ms: expect.any(Number), command: null });
  });
});

integration("run-query: the row limit and the size cap", () => {
  test("limit rows at most; truncated says there was one more", async () => {
    const count = async (limit: number) => {
      const { row_count, rows, truncated, command } = await postgres.query(db.readOnly, "SELECT id FROM order_items ORDER BY id", limit);
      return { row_count, held: rows.length, last: rows.at(-1)![0], truncated, command };
    };
    expect(await count(200)).toEqual({ row_count: 200, held: 200, last: "200", truncated: true, command: null });
    expect(await count(499)).toEqual({ row_count: 499, held: 499, last: "499", truncated: true, command: null });
    // Exactly as many rows as the limit: all of them, and not truncated.
    expect(await count(500)).toEqual({ row_count: 500, held: 500, last: "500", truncated: false, command: "SELECT" });
    expect(await count(1000)).toEqual({ row_count: 500, held: 500, last: "500", truncated: false, command: "SELECT" });
    expect(await count(1)).toEqual({ row_count: 1, held: 1, last: "1", truncated: true, command: null });
  });

  test("the server produces limit + 1 rows and no more", async () => {
    // Row 5 divides by zero: a statement asked for 3 rows (4 produced) never gets there; asked for 4 (5 produced), it does.
    const sql = "SELECT i, 10 / (5 - i) FROM generate_series(1, 1000000) AS i";
    expect(await postgres.query(db.readOnly, sql, 3)).toMatchObject({ rows: [[1, 2], [2, 3], [3, 5]], row_count: 3, truncated: true });
    expect(await failure(postgres.query(db.readOnly, sql, 4))).toMatchObject({ code: "QUERY_FAILED", message: "division by zero (SQLSTATE 22012)", sqlstate: "22012" });
    // The same through small fetches: the limit holds across them.
    const small = createPostgres({ fetchRows: 2 });
    expect(await small.query(db.readOnly, sql, 3)).toMatchObject({ row_count: 3, truncated: true });
    expect(await failure(small.query(db.readOnly, sql, 4))).toMatchObject({ code: "QUERY_FAILED", message: "division by zero (SQLSTATE 22012)", sqlstate: "22012" });
  });

  test("a statement with a hundred million rows answers at once with the first ones", async () => {
    const started = Date.now();
    const result = await postgres.query(db.readOnly, "SELECT generate_series(1, 100000000)", 1000);
    expect(result).toMatchObject({ row_count: 1000, truncated: true });
    expect(result.rows.at(-1)).toEqual([1000]);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("fetching in batches gives the same answer as one fetch", async () => {
    const sql = "SELECT id, sku, price FROM products ORDER BY id";
    const whole = await postgres.query(db.readOnly, sql, 1000);
    for (const fetchRows of [1, 7, 39, 40, 41]) {
      const batched = await createPostgres({ fetchRows }).query(db.readOnly, sql, 1000);
      expect({ ...batched, elapsed_ms: 0 }).toEqual({ ...whole, elapsed_ms: 0 });
    }
    expect(whole).toMatchObject({ row_count: 40, truncated: false, command: "SELECT" });
  });

  test("the rows of an answer take 512 KiB of JSON at most; the row that would pass it is left out", async () => {
    expect(DEFAULT_RESULT_MAX_BYTES).toBe(524_288);
    const result = await postgres.query(db.readOnly, "SELECT repeat('x', 2000) FROM generate_series(1, 1000)", 1000);
    // A row is ["xxx…"]: 2004 bytes and its comma; 261 of them fit in 524288 bytes, 262 do not.
    expect(result).toMatchObject({ row_count: 261, truncated: true });
    expect(Buffer.byteLength(JSON.stringify(result.rows))).toBeLessThanOrEqual(DEFAULT_RESULT_MAX_BYTES);
    expect(Buffer.byteLength(JSON.stringify(result.rows)) + 2005).toBeGreaterThan(DEFAULT_RESULT_MAX_BYTES);
  });

  test("the cap counts bytes, not characters, and may leave no row at all", async () => {
    const tight = createPostgres({ resultMaxBytes: 1000 });
    // "é" is two bytes: 100 of them and the brackets and quotes are 204 bytes and a comma.
    expect(await tight.query(db.readOnly, "SELECT repeat('é', 100) FROM generate_series(1, 50)", 50)).toMatchObject({ row_count: 4, truncated: true });
    expect(await tight.query(db.readOnly, "SELECT repeat('x', 1500)", 50)).toMatchObject({ columns: [{ name: "repeat", type: "text" }], rows: [], row_count: 0, truncated: true, command: "SELECT" });
    expect(await tight.query(db.readOnly, "SELECT 1", 50)).toMatchObject({ rows: [[1]], truncated: false });
  });

  test("the cells that were cut are listed, each with its place and the whole text's length", async () => {
    const sql = "SELECT n, repeat('ab', 1500) AS long, 'short' AS short, repeat('x', n * 1000) AS grows FROM generate_series(1, 3) AS n";
    const result = await postgres.query(db.readOnly, sql, 10);
    // Row 0: `long` (3000). Rows 1 and 2: `long`, and `grows` once it passes 2000 characters (3000 at n = 3; 2000 at n = 2 is whole).
    expect(result.cut_cells).toEqual([[0, 1, 3000], [1, 1, 3000], [2, 1, 3000], [2, 3, 3000]]);
    for (const [row, column] of result.cut_cells) expect(result.rows[row]![column]).toHaveLength(2001);
    expect(result.rows[1]![3]).toHaveLength(2000);
    // The length is the one `length()` gives in SQL, whatever the characters.
    const emoji = await postgres.query(db.readOnly, "SELECT length(repeat('😀', 2500)), repeat('😀', 2500)", 10);
    expect(emoji.rows[0]![0]).toBe(2500);
    expect(emoji.cut_cells).toEqual([[0, 1, 2500]]);
    expect((await postgres.query(db.readOnly, "SELECT repeat('x', 2000)", 10)).cut_cells).toEqual([]);
  });

  test("a row the size cap leaves out lists no cut cell", async () => {
    const tight = createPostgres({ resultMaxBytes: 5000 });
    const result = await tight.query(db.readOnly, "SELECT repeat('x', 3000) FROM generate_series(1, 5)", 50);
    expect(result).toMatchObject({ row_count: 2, truncated: true });
    expect(result.cut_cells).toEqual([[0, 0, 3000], [1, 0, 3000]]);
  });
});

integration("the bytes of a row, counted as they arrive", () => {
  const TOO_LARGE = { status: 413, code: "RESULT_TOO_LARGE", message: `a row of the answer takes more than ${DEFAULT_ROW_MAX_BYTES} bytes as the database sends it: select fewer or shorter columns` };

  test("a row past rowMaxBytes (4 MiB by default) is RESULT_TOO_LARGE, and the worker stops receiving near that size", async () => {
    expect(DEFAULT_ROW_MAX_BYTES).toBe(4_194_304);
    // One cell of 100 MB, cut by the count on the socket long before the driver has it whole.
    for (const [rowMaxBytes, expected] of [[DEFAULT_ROW_MAX_BYTES, TOO_LARGE], [1_048_576, { code: "RESULT_TOO_LARGE" }]] as const) {
      const proxy = await countingProxy();
      try {
        expect(await failure(createPostgres({ rowMaxBytes }).query(proxy.connection, "SELECT repeat('x', 100000000)", 10))).toMatchObject(expected);
        // What the worker took in, plus what was still on its way to it: far from the 100 MB sent whole.
        expect(proxy.passed()).toBeGreaterThan(rowMaxBytes);
        expect(proxy.passed()).toBeLessThan(rowMaxBytes + IN_FLIGHT_MAX_BYTES);
      } finally {
        await proxy.close();
      }
    }
  });

  test("rows are counted one at a time: many rows longer than the answer keeps pass, cut; only one row past the cap is refused", async () => {
    // 200 rows of 60000 hex characters: 12 MB on the wire, each cell cut to 2000 characters in the answer.
    const sql = "SELECT decode(repeat('ab', 30000), 'hex') FROM generate_series(1, 200)";
    const result = await postgres.query(db.readOnly, sql, 1000);
    expect(result).toMatchObject({ row_count: 200, truncated: false, command: "SELECT" });
    expect(result.cut_cells).toHaveLength(200);
    expect(await failure(createPostgres({ rowMaxBytes: 50_000 }).query(db.readOnly, sql, 1000))).toMatchObject({ status: 413, code: "RESULT_TOO_LARGE" });
  });

  test("a connection dropped at the cap is closed like any other", async () => {
    await failure(createPostgres({ rowMaxBytes: 1_048_576 }).query(db.readOnly, "SELECT repeat('x', 5000000)", 10));
    let open = -1;
    for (let attempt = 0; attempt < 40 && open !== 0; attempt++) {
      open = await openConnections();
      if (open !== 0) await Bun.sleep(50);
    }
    expect(open).toBe(0);
  });
});

integration("run-statement: a write runs to its end", () => {
  // As the superuser with the role check off (`asSuperuser`): a schema of its own, with a table and
  // a function that adds a row to it per call. Dropped at the end, so the other suites never see it.
  beforeAll(async () => {
    await asAdmin("DROP SCHEMA IF EXISTS explorer_writes CASCADE");
    await asAdmin("CREATE SCHEMA explorer_writes");
    await asAdmin("CREATE TABLE explorer_writes.marks (i int)");
    await asAdmin("CREATE FUNCTION explorer_writes.mark(i int) RETURNS int LANGUAGE sql AS 'INSERT INTO explorer_writes.marks VALUES (i) RETURNING i'");
  });
  afterAll(() => asAdmin("DROP SCHEMA explorer_writes CASCADE"));
  beforeEach(() => asAdmin("TRUNCATE explorer_writes.marks"));
  const marks = async () => (await asAdmin<[number]>("SELECT count(*)::int4 FROM explorer_writes.marks"))[0]![0];

  test("a SELECT that writes on every row runs on all of them, not only on the rows it answers with", async () => {
    // The statement action keeps 50 rows: a read would stop at 51, and a write committed there would leave 149 rows undone.
    const result = await asSuperuser.query(db.admin, "SELECT explorer_writes.mark(i) FROM generate_series(1, 200) AS i", 50, "write");
    expect(result).toMatchObject({ row_count: 50, truncated: true, command: "SELECT", rows_affected: 200 });
    expect(await marks()).toBe(200);
  });

  test("the count is the whole statement's, across fetches: INSERT … RETURNING and a data-modifying CTE", async () => {
    for (const fetchRows of [100, 7]) {
      const writer = createPostgres({ allowSuperuser: true, fetchRows });
      expect(await writer.query(db.admin, "INSERT INTO explorer_writes.marks SELECT i FROM generate_series(1, 200) AS i RETURNING i", 50, "write")).toMatchObject({ row_count: 50, truncated: true, command: "INSERT", rows_affected: 200 });
      expect(await writer.query(db.admin, "WITH added AS (INSERT INTO explorer_writes.marks SELECT i FROM generate_series(1, 120) AS i RETURNING i) SELECT i FROM added", 50, "write")).toMatchObject({ truncated: true, command: "SELECT", rows_affected: 120 });
    }
    expect(await marks()).toBe(2 * 320);
  });

  test("a statement that fails past the rows it answers with commits nothing", async () => {
    // Row 150 divides by zero: after the answer's 50 rows, while the rest is read.
    const error = await failure(asSuperuser.query(db.admin, "SELECT explorer_writes.mark(i), 1 / (150 - i) FROM generate_series(1, 200) AS i", 50, "write"));
    expect(error).toMatchObject({ code: "QUERY_FAILED", sqlstate: "22012" });
    expect(await marks()).toBe(0);
  });

  test("a row past rowMaxBytes while the rest is read rolls the whole statement back, and says so", async () => {
    const capped = createPostgres({ allowSuperuser: true, rowMaxBytes: 1_048_576 });
    const error = await failure(capped.query(db.admin, "SELECT explorer_writes.mark(i), CASE WHEN i = 150 THEN repeat('x', 2000000) END FROM generate_series(1, 200) AS i", 50, "write"));
    expect(error).toMatchObject({ status: 413, code: "RESULT_TOO_LARGE", message: "a row of the answer takes more than 1048576 bytes as the database sends it: the statement was stopped and rolled back, nothing was applied" });
    expect(await marks()).toBe(0);
  });

  test("100000 small rows are read to the end without reaching rowMaxBytes: each row is counted on its own", async () => {
    // About 1.6 MB of rows on the wire, 25 times this cap.
    const capped = createPostgres({ allowSuperuser: true, rowMaxBytes: 65_536 });
    expect(await capped.query(db.admin, "SELECT explorer_writes.mark(i) FROM generate_series(1, 100000) AS i", 50, "write")).toMatchObject({ row_count: 50, truncated: true, command: "SELECT", rows_affected: 100000 });
    expect(await marks()).toBe(100000);
  });
});

integration("turns on the database", () => {
  test(`at most maxConcurrent requests (${DEFAULT_MAX_CONCURRENT} by default) hold a connection; the next waits its turn, and one with no turn within the deadline is WORKER_BUSY`, async () => {
    expect(DEFAULT_MAX_CONCURRENT).toBe(8);
    const one = createPostgres({ maxConcurrent: 1, deadlineMs: 1000 });
    const started = Date.now();
    const first = one.query(db.readOnly, "SELECT pg_sleep(0.6)", 10);
    // Waits for the first (0.6 s, within its 1 s), then runs.
    const second = one.query(db.readOnly, "SELECT 2 FROM pg_sleep(0.6)", 10);
    // Waits behind both: no turn within 1 s.
    const third = failure(one.query(db.readOnly, "SELECT 3", 10));
    await Bun.sleep(300);
    expect(await openConnections()).toBe(1);
    expect(await third).toMatchObject({ status: 429, code: "WORKER_BUSY", message: "the worker is running the most requests it runs at once (1) and none ended within 1000 ms: nothing ran, try again" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
    await first;
    expect((await second).rows).toEqual([[2]]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1200);
  });

  test("a turn comes back however its request ended", async () => {
    const one = createPostgres({ maxConcurrent: 1, deadlineMs: 300, rowMaxBytes: 1_048_576, warn: () => {} });
    // Each next request finds the turn free within its 300 ms only if the one before gave it back.
    expect(await failure(one.query(db.readOnly, "SELECT pg_sleep(2)", 10))).toMatchObject({ code: "DATABASE_UNREACHABLE" });
    expect(await failure(one.query(db.readOnly, "SELECT repeat('x', 5000000)", 10))).toMatchObject({ code: "RESULT_TOO_LARGE" });
    expect(await failure(one.query(db.readOnly, "SELECT * FROM nope", 10))).toMatchObject({ code: "QUERY_FAILED" });
    expect(await failure(one.query({ ...db.readOnly, port: 1 }, "SELECT 1", 10))).toMatchObject({ code: "DATABASE_UNREACHABLE" });
    expect(await failure(one.query(db.admin, "SELECT 1", 10))).toMatchObject({ code: "ROLE_NOT_SUPPORTED" });
    expect((await one.query(db.readOnly, "SELECT 1", 10)).rows).toEqual([[1]]);
    expect((await one.describe(db.readOnly)).engine).toBe("postgresql");
  });
});

describe("a request's time left (RequestOptions): the shorter of it and the worker's own limits holds; no database needed", () => {
  const at = (address: { host: string; port: number }) => ({ host: address.host, port: address.port, database: "shop", user: "app", password: "pw", ssl: false });

  test("waiting for a turn ends with the time left: WORKER_BUSY, and the request never connects", async () => {
    const holder = await standIn("hold");
    const target = await standIn("drop");
    const one = createPostgres({ maxConcurrent: 1, connectTimeoutMs: 5000, deadlineMs: 5000, warn: () => {} });
    const holding = one.query(at(holder.address), "SELECT 1", 1).catch(() => {});
    try {
      const started = Date.now();
      expect(await failure(one.query(at(target.address), "SELECT 1", 1, "read", { timeLeftMs: 300 }))).toMatchObject({ status: 429, code: "WORKER_BUSY", message: "the worker is running the most requests it runs at once (1) and none ended within 300 ms: nothing ran, try again" });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(target.reached()).toBe(0);
    } finally {
      holder.release();
      await holding;
      await holder.close();
      await target.close();
    }
  });

  test("a turn that comes with too little time left is given back unused: WORKER_BUSY, and the request never connects", async () => {
    let clock = 0;
    const holder = await standIn("hold");
    const target = await standIn("drop");
    const one = createPostgres({ maxConcurrent: 1, connectTimeoutMs: 5000, deadlineMs: 5000, now: () => clock, warn: () => {} });
    const holding = one.query(at(holder.address), "SELECT 1", 1).catch(() => {});
    try {
      const waiting = failure(one.query(at(target.address), "SELECT 1", 1, "read", { timeLeftMs: 2000 }));
      while (holder.reached() < 1) await Bun.sleep(5);
      // The worker's clock passes the time left while the request waits (a stalled process), and then the turn comes back.
      clock = 2000 - MIN_TIME_LEFT_MS + 1;
      holder.release();
      expect(await waiting).toMatchObject({ status: 429, code: "WORKER_BUSY", message: "a turn on the database came with too little left of the 2000 ms this request had: nothing ran, try again" });
      expect(target.reached()).toBe(0);
      // That turn is free again: the next request connects at once.
      expect(await failure(one.query(at(target.address), "SELECT 1", 1))).toMatchObject({ code: "DATABASE_UNREACHABLE" });
      expect(target.reached()).toBe(1);
    } finally {
      await holding;
      await holder.close();
      await target.close();
    }
  });

  test("onTurn runs with the turn in hand and before the connection opens, never without a turn; if it throws or takes all the time left, nothing connects and the turn comes back", async () => {
    let clock = 0;
    const holder = await standIn("hold");
    const target = await standIn("drop");
    const one = createPostgres({ maxConcurrent: 1, connectTimeoutMs: 5000, deadlineMs: 5000, now: () => clock, warn: () => {} });
    const holding = one.query(at(holder.address), "SELECT 1", 1).catch(() => {});
    const calls: Array<[number, number]> = [];
    const onTurn = async (leftMs: number) => void calls.push([leftMs, target.reached()]);
    try {
      expect(await failure(one.describe(at(target.address), { timeLeftMs: 50, onTurn }))).toMatchObject({ code: "WORKER_BUSY" });
      expect(calls).toEqual([]);
      holder.release();
      await holding;
      const refused = new QueryError("refused", 409, "REFUSED");
      expect(await failure(one.describe(at(target.address), { timeLeftMs: 1000, onTurn: () => Promise.reject(refused) }))).toBe(refused);
      expect(await failure(one.query(at(target.address), "SELECT 1", 1, "read", { timeLeftMs: 1000, onTurn: async () => void (clock += 1000) }))).toMatchObject({ status: 408, code: "QUERY_TIMEOUT" });
      expect(target.reached()).toBe(0);
      // The one turn is free after both: this request takes it at once.
      expect(await failure(one.query(at(target.address), "SELECT 1", 1, "read", { timeLeftMs: 1000, onTurn }))).toMatchObject({ code: "DATABASE_UNREACHABLE" });
      expect([calls, target.reached()]).toEqual([[[1000, 0]], 1]);
    } finally {
      holder.release();
      await holding;
      await holder.close();
      await target.close();
    }
  });

  test("a request still running when its time left is up is dropped then, query or describe: QUERY_TIMEOUT, and its turn comes back", async () => {
    const silent = await standIn("hold");
    const target = await standIn("drop");
    const one = createPostgres({ maxConcurrent: 1, connectTimeoutMs: 5000, deadlineMs: 5000, now: () => 0, warn: () => {} });
    try {
      const started = Date.now();
      const timedOut = { status: 408, code: "QUERY_TIMEOUT", message: "the request did not end within the 300 ms it had left" };
      expect(await failure(one.query(at(silent.address), "SELECT 1", 1, "read", { timeLeftMs: 300 }))).toMatchObject(timedOut);
      expect(await failure(one.describe(at(silent.address), { timeLeftMs: 300 }))).toMatchObject(timedOut);
      expect(Date.now() - started).toBeLessThan(2000);
      // With the one turn held, this would wait its 300 ms and be WORKER_BUSY.
      expect(await failure(one.query(at(target.address), "SELECT 1", 1, "read", { timeLeftMs: 300 }))).toMatchObject({ code: "DATABASE_UNREACHABLE" });
    } finally {
      await silent.close();
      await target.close();
    }
  });

  test("a time left longer than the worker's own deadline changes nothing: the deadline holds", async () => {
    const silent = await standIn("hold");
    const one = createPostgres({ connectTimeoutMs: 5000, deadlineMs: 300, now: () => 0, warn: () => {} });
    try {
      expect(await failure(one.query(at(silent.address), "SELECT 1", 1, "read", { timeLeftMs: 60_000 }))).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE", message: "the database did not answer within 300 ms" });
    } finally {
      await silent.close();
    }
  });
});

integration("a request's time left, on the database", () => {
  const TIMEOUT = "select setting::int4 from pg_settings where name = 'statement_timeout'";

  /** A worker whose clock jumps `connectMs` as its connection opens: a connection that took that long. */
  async function slowToConnect(connectMs: number) {
    let skipped = 0;
    const proxy = await countingProxy(() => void (skipped += connectMs));
    return { proxy, worker: createPostgres({ now: () => Date.now() + skipped, warn: () => {} }) };
  }

  test("statement_timeout is the shorter of the worker's own and what is left once connected", async () => {
    const own = await postgres.query(db.readOnly, TIMEOUT, 1);
    const plenty = await postgres.query(db.readOnly, TIMEOUT, 1, "read", { timeLeftMs: 60_000 });
    expect([own.rows, plenty.rows]).toEqual([[[DEFAULT_STATEMENT_TIMEOUT_MS]], [[DEFAULT_STATEMENT_TIMEOUT_MS]]]);
    const { proxy, worker } = await slowToConnect(3000);
    try {
      const { rows } = await worker.query(proxy.connection, TIMEOUT, 1, "read", { timeLeftMs: 7000 });
      expect(rows[0]![0] as number).toBeGreaterThan(3000);
      expect(rows[0]![0] as number).toBeLessThanOrEqual(4000);
    } finally {
      await proxy.close();
    }
  });

  test("too little left once connected: QUERY_TIMEOUT, and the statement is never sent", async () => {
    for (const connectMs of [5000 - MIN_TIME_LEFT_MS + 1, 5000, 9000]) {
      const { proxy, worker } = await slowToConnect(connectMs);
      try {
        expect(await failure(worker.query(proxy.connection, TIMEOUT, 1, "read", { timeLeftMs: 5000 }))).toMatchObject({ status: 408, code: "QUERY_TIMEOUT", message: "the 5000 ms this request had ran out while connecting: the statement was not run" });
        expect(proxy.sent()).toContain("browser_ro");
        expect(proxy.sent()).not.toContain("BEGIN");
        expect(proxy.sent()).not.toContain("pg_settings");
      } finally {
        await proxy.close();
      }
    }
  });

  test("a statement the server stops at a shortened timeout is QUERY_TIMEOUT, not QUERY_CANCELED", async () => {
    const { proxy, worker } = await slowToConnect(4500);
    try {
      const stopped = await failure(worker.query(proxy.connection, "select pg_sleep(20)", 1, "read", { timeLeftMs: 5000 }));
      expect(stopped).toMatchObject({ status: 408, code: "QUERY_TIMEOUT" });
      expect(stopped.message).toMatch(/\(statements may run for \d{3} ms\)$/);
    } finally {
      await proxy.close();
    }
  });

  test("reads cut one after another leave no query running on the server", async () => {
    const worker = createPostgres({ maxConcurrent: 2, warn: () => {} });
    for (let wave = 0; wave < 4; wave++) {
      const cut = await Promise.all([1, 2].map(() => failure(worker.query(db.readOnly, "select pg_sleep(29)", 1, "read", { timeLeftMs: 600 }))));
      expect(cut.map(({ code }) => code)).toEqual(["QUERY_TIMEOUT", "QUERY_TIMEOUT"]);
    }
    await Bun.sleep(300);
    const [[running]] = await asAdmin<[number]>("SELECT count(*)::int4 FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'select pg_sleep(29)%'") as [[number]];
    expect(running).toBe(0);
  });
});

integration("run-query: read-only, by the database", () => {
  // As the superuser: nothing but the transaction stands in the way of these.
  // READ_ONLY: the statement would write. SEVERAL_STATEMENTS: the text holds more than one. Anything else the database refuses is QUERY_FAILED.
  const refused = async (sql: string, message: RegExp | string, code = "READ_ONLY") => {
    const error = await failure(asSuperuser.query(db.admin, sql, 200));
    expect({ sql, status: error.status, code: error.code }).toEqual({ sql, status: 400, code });
    if (typeof message === "string") expect(error.message).toBe(message);
    else expect(error.message).toMatch(message);
    expect(await snapshot()).toEqual(SEEDED);
  };

  test("the statement runs in a read-only transaction", async () => {
    expect((await asSuperuser.query(db.admin, "SELECT current_setting('transaction_read_only'), current_setting('statement_timeout'), current_setting('bytea_output'), current_setting('standard_conforming_strings'), current_user::text", 10)).rows).toEqual([["on", "10s", "hex", "on", "postgres"]]);
    expect(DEFAULT_STATEMENT_TIMEOUT_MS).toBe(10_000);
  });

  test("INSERT, UPDATE, DELETE and TRUNCATE change nothing", async () => {
    await refused("INSERT INTO customers (id, full_name, email, country, is_active, loyalty_points, lifetime_value, tags, signup_date, created_at) VALUES (999, 'x', 'x@example.com', 'US', true, 0, 0, '{}', now(), now())", "cannot execute INSERT in a read-only transaction");
    await refused("UPDATE customers SET full_name = 'changed'", "cannot execute UPDATE in a read-only transaction");
    await refused("DELETE FROM order_items", "cannot execute DELETE in a read-only transaction");
    await refused("TRUNCATE order_items, orders", "cannot execute TRUNCATE TABLE in a read-only transaction");
    expect(await asAdmin("SELECT full_name FROM customers WHERE id = 3")).toEqual([["Noah Becker"]]);
  });

  test("CREATE, ALTER, DROP, GRANT and temporary tables change nothing", async () => {
    await refused("CREATE TABLE escaped (i integer)", "cannot execute CREATE TABLE in a read-only transaction");
    await refused("CREATE TEMP TABLE scratch (i integer)", "cannot execute CREATE TABLE in a read-only transaction");
    await refused("ALTER TABLE customers ADD COLUMN extra text", "cannot execute ALTER TABLE in a read-only transaction");
    await refused("DROP TABLE order_items", "cannot execute DROP TABLE in a read-only transaction");
    await refused("GRANT ALL ON ALL TABLES IN SCHEMA public TO browser_ro", "cannot execute GRANT in a read-only transaction");
    await refused("CREATE ROLE intruder SUPERUSER", "cannot execute CREATE ROLE in a read-only transaction");
    expect(await asAdmin("SELECT to_regclass('public.escaped'), (SELECT count(*)::int4 FROM pg_roles WHERE rolname = 'intruder')")).toEqual([[null, 0]]);
  });

  test("a write hidden in a SELECT, a CTE, EXPLAIN ANALYZE or a DO block changes nothing", async () => {
    await refused("WITH gone AS (DELETE FROM order_items RETURNING *) SELECT count(*) FROM gone", /^cannot execute \w+ in a read-only transaction$/);
    await refused("SELECT * INTO escaped FROM customers", "cannot execute SELECT INTO in a read-only transaction");
    await refused("EXPLAIN ANALYZE DELETE FROM order_items", "cannot execute DELETE in a read-only transaction");
    await refused("DO $$ BEGIN DELETE FROM order_items; END $$", /^cannot execute DELETE in a read-only transaction/);
    await refused("COPY customers FROM '/dev/null'", "cannot execute COPY FROM in a read-only transaction");
  });

  test("a second statement is never run: the server refuses the whole text", async () => {
    const twoStatements = "cannot insert multiple commands into a prepared statement";
    await refused("SELECT 1; DROP TABLE customers", twoStatements, "SEVERAL_STATEMENTS");
    await refused("SELECT 1; DROP TABLE x", twoStatements, "SEVERAL_STATEMENTS");
    await refused("COMMIT; CREATE TABLE escaped (i integer)", twoStatements, "SEVERAL_STATEMENTS");
    await refused("COMMIT; DELETE FROM order_items; BEGIN", twoStatements, "SEVERAL_STATEMENTS");
    await refused("ROLLBACK; BEGIN; CREATE TABLE escaped (i integer); COMMIT", twoStatements, "SEVERAL_STATEMENTS");
    await refused("SET TRANSACTION READ WRITE; CREATE TABLE escaped (i integer)", twoStatements, "SEVERAL_STATEMENTS");
    expect(await asAdmin("SELECT to_regclass('public.escaped'), to_regclass('public.customers')::text")).toEqual([[null, "customers"]]);
  });

  test("the transaction cannot be made read-write from inside a statement", async () => {
    await refused("DO $$ BEGIN SET TRANSACTION READ WRITE; CREATE TABLE escaped (i integer); END $$", /^transaction read-write mode must be set before any query/, "QUERY_FAILED");
    await refused("DO $$ BEGIN COMMIT; CREATE TABLE escaped (i integer); END $$", /^invalid transaction termination/, "QUERY_FAILED");
    await refused("SELECT set_config('transaction_read_only', 'off', true)", "transaction read-write mode must be set before any query (SQLSTATE 25001)", "QUERY_FAILED");
    expect(await asAdmin("SELECT to_regclass('public.escaped')")).toEqual([[null]]);
  });

  test("a lone COMMIT, ROLLBACK or SET TRANSACTION READ WRITE ends the request with nothing to follow it", async () => {
    // Each is the request's only statement: the transaction it frees or opens for writing is closed with the connection.
    expect(await asSuperuser.query(db.admin, "COMMIT", 200)).toMatchObject({ command: "COMMIT", rows: [] });
    expect(await asSuperuser.query(db.admin, "ROLLBACK", 200)).toMatchObject({ command: "ROLLBACK", rows: [] });
    expect(await asSuperuser.query(db.admin, "SET TRANSACTION READ WRITE", 200)).toMatchObject({ command: "SET", rows: [] });
    expect(await asSuperuser.query(db.admin, "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE", 200)).toMatchObject({ command: "SET" });
    expect(await snapshot()).toEqual(SEEDED);
    // The next request is a new connection in a new read-only transaction.
    await refused("CREATE TABLE escaped (i integer)", "cannot execute CREATE TABLE in a read-only transaction");
  });

  test("nothing a statement sets reaches the next request", async () => {
    await postgres.query(db.readOnly, "SET statement_timeout = 0", 10);
    await postgres.query(db.readOnly, "SELECT set_config('statement_timeout', '0', false), set_config('application_name', 'left-behind', false)", 10);
    expect((await postgres.query(db.readOnly, "SELECT current_setting('statement_timeout'), current_setting('application_name'), current_setting('transaction_read_only')", 10)).rows).toEqual([["10s", "np-sql-browser", "on"]]);
  });

  test("COPY … TO STDOUT, which would stream past the row limit, is refused", async () => {
    for (const sql of ["COPY customers TO STDOUT", "COPY (SELECT generate_series(1, 100000000)) TO STDOUT"]) {
      const started = Date.now();
      expect(await failure(postgres.query(db.readOnly, sql, 10))).toMatchObject({ status: 400, code: "QUERY_FAILED", message: "COPY … TO STDOUT is not supported: SELECT the rows instead" });
      expect(Date.now() - started).toBeLessThan(1500);
    }
    // The worker still answers afterwards.
    expect((await postgres.query(db.readOnly, "SELECT 1", 10)).rows).toEqual([[1]]);
  });

  test("the browser's own role cannot write either, whatever the transaction", async () => {
    const asRole = async (sql: string) => (await failure(postgres.query(db.readOnly, sql, 10))).message;
    expect(await asRole("DELETE FROM order_items")).toBe("cannot execute DELETE in a read-only transaction");
    expect(await asRole("CREATE TABLE escaped (i integer)")).toBe("cannot execute CREATE TABLE in a read-only transaction");
    // What only the role stops (a read-only transaction allows it): reading what it was not granted.
    expect(await asRole("SELECT * FROM pg_authid")).toBe("permission denied for table pg_authid (SQLSTATE 42501)");
    expect(await asRole("COPY customers TO '/tmp/customers.csv'")).toMatch(/^permission denied to COPY to a file|must be superuser or have privileges of the pg_write_server_files role/);
    expect(await snapshot()).toEqual(SEEDED);
  });
});

integration("run-query: errors", () => {
  test("a database error is QUERY_FAILED with PostgreSQL's message, its SQLSTATE and the position it points at", async () => {
    expect(await failure(postgres.query(db.readOnly, "SELECT * FROM nope WHERE x = 1", 10))).toMatchObject({ status: 400, code: "QUERY_FAILED", message: 'relation "nope" does not exist (SQLSTATE 42P01) (position 15)', position: 15, sqlstate: "42P01" });
    expect(await failure(postgres.query(db.readOnly, "SELEC 1", 10))).toMatchObject({ status: 400, code: "QUERY_FAILED", message: 'syntax error at or near "SELEC" (SQLSTATE 42601) (position 1)', position: 1, sqlstate: "42601" });
    expect(await failure(postgres.query(db.readOnly, "SELECT id,\n       nam\nFROM customers", 10))).toMatchObject({ code: "QUERY_FAILED", message: 'column "nam" does not exist (SQLSTATE 42703) (position 19)', position: 19, sqlstate: "42703" });
    // A text in double quotes is read as a column's name: the same SQLSTATE, placed at the opening quote.
    const quoted = "SELECT * FROM customers WHERE full_name = \"Liam Nguyen\"";
    expect(await failure(postgres.query(db.readOnly, quoted, 10))).toMatchObject({ code: "QUERY_FAILED", sqlstate: "42703", position: quoted.indexOf('"') + 1 });
  });

  test("the position counts characters of the statement as it was written", async () => {
    const sql = "  /* ñandú 😀 */ SELECT missing FROM customers";
    const error = await failure(postgres.query(db.readOnly, sql, 10));
    // PostgreSQL counts characters (code points), 1-based: the emoji is one.
    expect(error.position).toBe([...sql].indexOf("m", [...sql].indexOf("T")) + 1);
    expect([...sql].slice(error.position! - 1, error.position! + 6).join("")).toBe("missing");
  });

  test("an error with no place in the statement has no position", async () => {
    const error = await failure(postgres.query(db.readOnly, "SELECT 1 / 0", 10));
    expect(error).toMatchObject({ status: 400, code: "QUERY_FAILED", message: "division by zero (SQLSTATE 22012)", sqlstate: "22012" });
    expect(error.position).toBeUndefined();
    expect(await failure(postgres.query(db.readOnly, "SELECT $1::int", 10))).toMatchObject({ code: "QUERY_FAILED", message: "bind message supplies 0 parameters, but prepared statement \"\" requires 1 (SQLSTATE 08P01)", sqlstate: "08P01" });
    expect(await failure(postgres.query(db.readOnly, "SELECT * FROM pg_authid", 10))).toMatchObject({ code: "QUERY_FAILED", message: "permission denied for table pg_authid (SQLSTATE 42501)", sqlstate: "42501" });
  });

  test("only a QUERY_FAILED the database raised carries a SQLSTATE: the worker's own codes already say which", async () => {
    for (const sql of ["DELETE FROM order_items", "SELECT 1; SELECT 2", "SELECT pg_cancel_backend(pg_backend_pid()), pg_sleep(5)", "COPY customers TO STDOUT"]) {
      const error = await failure(postgres.query(db.readOnly, sql, 10));
      expect([sql, error.sqlstate, /SQLSTATE/.test(error.message)]).toEqual([sql, undefined, false]);
    }
  });

  test("a statement cancelled before its budget is up is QUERY_CANCELED, not a timeout", async () => {
    // The statement cancels itself: same SQLSTATE as the timeout, long before the 10 s budget.
    const error = await failure(postgres.query(db.readOnly, "SELECT pg_cancel_backend(pg_backend_pid()), pg_sleep(5)", 10));
    expect(error).toMatchObject({ status: 409, code: "QUERY_CANCELED", message: "canceling statement due to user request" });
    expect(error.position).toBeUndefined();
  });

  test("a statement that outlives the budget is QUERY_TIMEOUT", async () => {
    const quick = createPostgres({ statementTimeoutMs: 300 });
    const started = Date.now();
    const error = await failure(quick.query(db.readOnly, "SELECT pg_sleep(30)", 10));
    expect(error).toMatchObject({ status: 408, code: "QUERY_TIMEOUT", message: "canceling statement due to statement timeout (statements may run for 300 ms)" });
    expect(error.position).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(3000);
    // The budget is per statement: a quick one right after is fine.
    expect((await quick.query(db.readOnly, "SELECT 1", 10)).rows).toEqual([[1]]);
  });

  test("the budget also stops a statement waiting on a lock, and one that only describes", async () => {
    const quick = createPostgres({ statementTimeoutMs: 300 });
    const holder = new pg.Client(db.admin);
    await holder.connect();
    try {
      await holder.query("BEGIN; LOCK TABLE analytics.daily_revenue IN ACCESS EXCLUSIVE MODE");
      expect(await failure(quick.query(db.readOnly, "SELECT * FROM analytics.daily_revenue", 10))).toMatchObject({ code: "QUERY_TIMEOUT" });
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  });

  test("a database that cannot be reached, or will not let the role in, is DATABASE_UNREACHABLE", async () => {
    // The answer says why in words that name no address and no user; what the driver said goes to the worker's log.
    const logged: string[] = [];
    const quiet = createPostgres({ warn: (message) => logged.push(message) });
    const unreachable = async (connection: typeof db.readOnly) => failure(quiet.query(connection, "SELECT 1", 10));
    expect(await unreachable({ ...db.readOnly, port: 1 })).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE", message: "could not connect to the database: nothing answered at its address" });
    expect(await unreachable({ ...db.readOnly, password: "not-the-password" })).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE", message: "could not connect to the database: it did not accept the link's user" });
    expect(await unreachable({ ...db.readOnly, database: "nope" })).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE", message: "could not connect to the database: the link's database does not exist on it" });
    expect(await unreachable({ ...db.readOnly, ssl: true })).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE", message: "could not connect to the database" });
    expect(logged).toHaveLength(4);
    expect(logged[0]).toContain(`could not connect to ${db.readOnly.host}:1/${db.readOnly.database} as ${db.readOnly.user}: `);
    expect(logged[0]).toContain("ECONNREFUSED");
    expect(logged[1]).toContain("password authentication failed");
    expect(logged[2]).toContain('database "nope" does not exist');
    expect(logged[3]).toContain("does not support SSL");
    for (const line of logged) expect(line).not.toContain("not-the-password");
    expect(await failure(quiet.describe({ ...db.readOnly, port: 1 }))).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE" });
  });

  test("a connection that takes too long to open is DATABASE_UNREACHABLE", async () => {
    // A server that accepts the connection and never speaks PostgreSQL.
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const started = Date.now();
      const error = await failure(createPostgres({ connectTimeoutMs: 300, warn: () => {} }).query({ ...db.readOnly, port: silent.port }, "SELECT 1", 10));
      expect(error).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE", message: "could not connect to the database: it did not answer in time" });
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      silent.stop(true);
    }
  });

  test("a database that stops answering is DATABASE_UNREACHABLE once the worker's own deadline passes", async () => {
    // The server's statement_timeout (10 s) is far away: only the worker's clock ends this one.
    const impatient = createPostgres({ deadlineMs: 300 });
    const started = Date.now();
    expect(await failure(impatient.query(db.readOnly, "SELECT pg_sleep(2)", 10))).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE", message: "the database did not answer within 300 ms" });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await failure(impatient.describe({ ...db.readOnly, port: 1 }))).toMatchObject({ code: "DATABASE_UNREACHABLE", message: "could not connect to the database: nothing answered at its address" });
  });

  test("a session the server ends half way is DATABASE_UNREACHABLE, and the request still ends", async () => {
    const running = failure(postgres.query(db.readOnly, "SELECT pg_sleep(30) /* to be terminated */", 10));
    let terminated = 0;
    for (let attempt = 0; attempt < 50 && !terminated; attempt++) {
      await Bun.sleep(50);
      terminated = (await asAdmin("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep(30) /* to be terminated */%' AND pid <> pg_backend_pid()")).length;
    }
    expect(terminated).toBe(1);
    expect(await running).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE", message: "the connection to the database was lost: terminating connection due to administrator command" });
  });
});

integration("run-query: connections", () => {
  test("every request closes its connection, however it ended", async () => {
    const quick = createPostgres({ statementTimeoutMs: 200 });
    await postgres.query(db.readOnly, "SELECT 1", 10);
    await postgres.query(db.readOnly, "SELECT * FROM order_items", 3);
    await postgres.describe(db.readOnly);
    await failure(postgres.query(db.readOnly, "SELECT * FROM nope", 10));
    await failure(postgres.query(db.readOnly, "SELECT 1; SELECT 2", 10));
    await failure(quick.query(db.readOnly, "SELECT pg_sleep(30)", 10));
    await postgres.query(db.readOnly, "COMMIT", 10);
    await failure(postgres.query(db.readOnly, "COPY customers TO STDOUT", 10));
    // A closed connection leaves pg_stat_activity as soon as its backend exits.
    let open = -1;
    for (let attempt = 0; attempt < 40 && open !== 0; attempt++) {
      [[open]] = await asAdmin<[number]>("SELECT count(*)::int4 FROM pg_stat_activity WHERE application_name = 'np-sql-browser'");
      if (open !== 0) await Bun.sleep(50);
    }
    expect(open).toBe(0);
  });

  test("a truncated statement leaves no transaction open and no lock behind", async () => {
    await postgres.query(db.readOnly, "SELECT * FROM orders", 1);
    // An ACCESS EXCLUSIVE lock is granted at once only when nothing else holds the table.
    const holder = new pg.Client(db.admin);
    await holder.connect();
    try {
      await holder.query("BEGIN; SET LOCAL lock_timeout = 500; LOCK TABLE orders IN ACCESS EXCLUSIVE MODE");
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
  });

  test("the timeout must be a positive integer: it is written into the transaction's opening", () => {
    for (const statementTimeoutMs of [0, -1, 1.5, Number.NaN, Number("10s")]) expect(() => createPostgres({ statementTimeoutMs })).toThrow(/statementTimeoutMs must be a positive integer/);
    expect(() => createPostgres({ connectTimeoutMs: Number.NaN })).toThrow(/connectTimeoutMs must be a positive integer/);
    expect(() => createPostgres({ rowMaxBytes: 0 })).toThrow(/rowMaxBytes must be a positive integer/);
    expect(() => createPostgres({ maxConcurrent: Number("eight") })).toThrow(/maxConcurrent must be a positive integer/);
  });
});

integration("the link's role", () => {
  test("a superuser role is refused before anything runs, for a description, a read and a write", async () => {
    for (const request of [() => postgres.describe(db.admin), () => postgres.query(db.admin, "SELECT 1", 10), () => postgres.query(db.admin, "DELETE FROM order_items", 10, "write")]) {
      expect(await failure(request())).toMatchObject({ status: 422, code: "ROLE_NOT_SUPPORTED", message: "the query explorer does not run with a superuser role: use a link without admin access" });
    }
    expect(await snapshot()).toEqual(SEEDED);
  });

  test("a role that is a member of a superuser role is refused too", async () => {
    const password = "member-password-0001";
    await asAdmin("DROP ROLE IF EXISTS explorer_member");
    await asAdmin("DROP ROLE IF EXISTS explorer_admins");
    await asAdmin("CREATE ROLE explorer_admins NOLOGIN SUPERUSER");
    await asAdmin(`CREATE ROLE explorer_member LOGIN PASSWORD '${password}' IN ROLE explorer_admins`);
    try {
      expect(await failure(postgres.query({ ...db.readOnly, user: "explorer_member", password }, "SELECT 1", 10))).toMatchObject({ code: "ROLE_NOT_SUPPORTED" });
    } finally {
      await asAdmin("DROP ROLE explorer_member");
      await asAdmin("DROP ROLE explorer_admins");
    }
  });

  test("the browser's own role runs", async () => {
    expect((await postgres.query(db.readOnly, "SELECT 1", 10)).rows).toEqual([[1]]);
  });
});

describe("postgres: the role check, against a fake connection", () => {
  const answering = (rows: unknown[][]): RoleCheckClient => ({ query: async () => ({ rows }) });

  test("a role flagged superuser is ROLE_NOT_SUPPORTED; any other role passes", async () => {
    expect(await failure(checkRole(answering([["t"]])))).toMatchObject({ status: 422, code: "ROLE_NOT_SUPPORTED" });
    expect(await checkRole(answering([["f"]]))).toBeUndefined();
  });

  test("an answer that is not t or f, or a check the database refuses, is ROLE_CHECK_FAILED", async () => {
    for (const rows of [[], [[null]], [["yes"]]]) expect(await failure(checkRole(answering(rows)))).toMatchObject({ status: 424, code: "ROLE_CHECK_FAILED" });
    const refused = Object.assign(new pg.DatabaseError("permission denied for view pg_roles", 0, "error"), { code: "42501" });
    expect(await failure(checkRole({ query: async () => Promise.reject(refused) }))).toMatchObject({ status: 424, code: "ROLE_CHECK_FAILED" });
  });
});

describe("postgres: without a database", () => {
  test("a connection refused is told apart from a statement that failed", async () => {
    const error = await failure(createPostgres().query({ host: "127.0.0.1", port: 1, database: "shop", user: "nobody", password: "none", ssl: false }, "SELECT 1", 10));
    expect(error).toMatchObject({ status: 424, code: "DATABASE_UNREACHABLE" });
  });
});
