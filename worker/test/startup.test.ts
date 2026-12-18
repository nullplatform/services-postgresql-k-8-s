import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { type PluginTestClient, startPluginProcess } from "@nullplatform/plugin/testing";
import { db, integration } from "./database";

// src/index.ts as it is started: without a connection resolver it starts and leaves the query
// explorer's actions alone (test/grpc.test.ts); with a resolver it refuses to start on a setting it
// cannot use, and otherwise answers the agent's gRPC protocol, running only the query explorer's
// actions. No database and no platform are
// needed: the URLs below point nowhere, and without an API key a read action is left alone before
// either is touched.

const ENTRY = resolve(import.meta.dir, "../src/index.ts");
const FIXTURE = resolve(import.meta.dir, "fixtures/entrypoint");
// A distinctive value: no output may contain it.
const PASSWORD = "startup-Example-0001";
const NOWHERE = `postgresql://nobody:${PASSWORD}@127.0.0.1:1/nowhere`;
/** A link action's notification, as the agent delivers it. */
const linkAction = (slug: string, id = "act-1") => ({ notification: { id, action: "service:action:create", slug, status: "pending", parameters: {}, specification: { id: "as-1", slug }, link: { id: "lnk-1" } } });
/** No platform: nothing listens there, and without an API key nothing is asked anyway. */
const NO_PLATFORM = { NP_API_KEY: "", NP_API_URL: "http://127.0.0.1:9" };

/** Runs the entry point once with exactly `env` (plus PATH) and `args`. */
async function start(env: Record<string, string>, args: string[] = []) {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

describe("startup: the connection resolver", () => {
  test("with none configured the worker starts: it describes itself as the image names it", async () => {
    const { stdout, exitCode } = await start({ NP_PACKAGE_NAME: "postgres-db", NP_PACKAGE_VERSION: "0.1.0" }, ["--describe"]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ name: "postgres-db", slug: "postgres-db", version: "0.1.0", components: [], agent: { selector: { package: "postgres-db" } } });
  });

  test("both settings at once, or a resolver it does not have, refuse to start, whatever it was started for", async () => {
    for (const env of [{ SQL_BROWSER_RESOLVER: "postgres-db", SQL_BROWSER_DEV_DATABASE_URL: NOWHERE }, { SQL_BROWSER_RESOLVER: "mysql" }] as Array<Record<string, string>>) {
      for (const args of [[], ["--describe"]]) {
        const { stdout, stderr, exitCode } = await start({ ...env, NP_ACTION_CONTEXT: JSON.stringify(linkAction("run-query")) }, args);
        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toContain("[sql-browser] refusing to start: ");
        expect(stderr).not.toContain(PASSWORD);
      }
    }
  });

  test("an invalid development URL refuses too, without printing it", async () => {
    const { stderr, exitCode } = await start({ SQL_BROWSER_DEV_DATABASE_URL: `postgresql://nobody:${PASSWORD}@127.0.0.1:1/nowhere?sslmode=require` }, ["--describe"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("[sql-browser] refusing to start: SQL_BROWSER_DEV_DATABASE_URL has sslmode=require");
    expect(stderr).not.toContain(PASSWORD);
  });

  test("a permission name that is not an authz action name refuses too, whatever it was started for", async () => {
    for (const env of [{ SQL_BROWSER_PERMISSION_READ: "" }, { SQL_BROWSER_PERMISSION_WRITE: "  " }, { SQL_BROWSER_PERMISSION_READ: "Service:Link:Read" }] as Array<Record<string, string>>) {
      for (const resolver of [{}, { SQL_BROWSER_DEV_DATABASE_URL: NOWHERE }] as Array<Record<string, string>>) {
        const { stdout, stderr, exitCode } = await start({ ...resolver, ...env, NP_ACTION_CONTEXT: JSON.stringify(linkAction("run-query")) }, ["--describe"]);
        expect(exitCode).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toContain(`[sql-browser] refusing to start: ${Object.keys(env)[0]}=`);
      }
    }
  });

  test("valid permission names start it", async () => {
    const { stdout, exitCode } = await start({ SQL_BROWSER_DEV_DATABASE_URL: NOWHERE, SQL_BROWSER_PERMISSION_READ: "example:explorer:read", SQL_BROWSER_PERMISSION_WRITE: "example:explorer:write" }, ["--describe"]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ name: "worker", components: [] });
  });

  test("a statement timeout that is not a number refuses too", async () => {
    const { stderr, exitCode } = await start({ SQL_BROWSER_DEV_DATABASE_URL: NOWHERE, SQL_BROWSER_STATEMENT_TIMEOUT_MS: "10s" }, ["--describe"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("statementTimeoutMs must be a positive integer");
  });

  test("with the development URL it describes itself, and says the resolver is the development one", async () => {
    const { stdout, stderr, exitCode } = await start({ SQL_BROWSER_DEV_DATABASE_URL: NOWHERE, NP_PACKAGE_VERSION: "0.1.0" }, ["--describe"]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ name: "worker", slug: "worker", version: "0.1.0", components: [] });
    expect(stderr).toContain("development connection resolver");
    expect(stdout + stderr).not.toContain(PASSWORD);
  });

  test("exec'd with a document, it answers it on stdout", async () => {
    const { stdout, exitCode } = await start({ SQL_BROWSER_DEV_DATABASE_URL: NOWHERE, ...NO_PLATFORM, NP_ACTION_CONTEXT: JSON.stringify(linkAction("run-query")) });
    expect(exitCode).toBe(0);
    expect(JSON.parse(JSON.parse(stdout).data.stdout)).toMatchObject({ action_id: "act-1", status: "ignored", code: "NO_CREDENTIALS" });
  });
});

describe("over the agent's gRPC protocol", () => {
  let plugin: PluginTestClient;

  beforeAll(async () => {
    plugin = await startPluginProcess(ENTRY, {
      env: {
        SQL_BROWSER_DEV_DATABASE_URL: NOWHERE,
        NP_SCOPE_ENTRYPOINT: FIXTURE,
        NP_SERVICE_PATH: "/app/pkg/postgres-db",
        // No platform at all: an action is left alone before any request (NO_CREDENTIALS).
        ...NO_PLATFORM,
      },
    });
  });

  afterAll(() => plugin?.stop());

  test("the read actions and run-statement are the worker's: without an API key each is left alone", async () => {
    for (const slug of ["describe-database", "run-query", "run-statement"]) {
      const response = await plugin.execute(linkAction(slug, `act-${slug}`));
      expect(response.result).toMatchObject({ success: true, exitCode: 0 });
      expect(JSON.parse((response.result?.data as { stdout: string }).stdout)).toMatchObject({ action_id: `act-${slug}`, status: "ignored" });
    }
  });

  test("any other command is left alone: with a resolver the worker never runs the bash entrypoint", async () => {
    for (const document of [linkAction("delete-object"), { notification: { action: "service:action:create", slug: "create-database" } }, { notification: { id: "exec-1", action: "catalog:action:create", slug: "run-query", specification: { slug: "sql_browser" } } }]) {
      const response = await plugin.execute(document);
      expect(response.result).toMatchObject({ success: true, exitCode: 0 });
      const data = response.result?.data as { stdout: string };
      // The fixture entrypoint would have printed the context: it never ran.
      expect(data.stdout).not.toContain("context=");
      expect(JSON.parse(data.stdout)).toMatchObject({ status: "ignored", code: "SQL_BROWSER_ONLY" });
    }
  });
});

integration("the worker as started, against the local database (dev/run.ts: nullplatform is a stand-in over HTTP)", () => {
  const dev = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, resolve(import.meta.dir, "../dev/run.ts"), ...args], { env: { PATH: process.env.PATH ?? "", SQL_BROWSER_DEV_DATABASE_URL: db.url }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { result: JSON.parse(stdout), stdout, stderr, exitCode };
  };

  test("run-query: token, action, link, its specifications and authz over HTTP, then the rows, sealed and opened", async () => {
    const { result, stdout, stderr, exitCode } = await dev("run-query", "SELECT id, sku, price, is_available FROM products ORDER BY id", "2");
    expect(exitCode).toBe(0);
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({
      columns: [{ name: "id", type: "int4" }, { name: "sku", type: "text" }, { name: "price", type: "numeric" }, { name: "is_available", type: "bool" }],
      rows: [[1, "SKU-0001", "16.34", true], [2, "SKU-0002", "22.69", true]],
      row_count: 2,
      truncated: true,
      cut_cells: [],
      elapsed_ms: expect.any(Number),
      command: null,
    });
    // Neither the answer nor the log carries the database's password.
    expect(stdout + stderr).not.toContain(db.readOnly.password);
  });

  test("describe-database, a write refused as one, and a read the database refuses", async () => {
    const described = await dev("describe-database");
    expect(described.result.data.schemas.map((schema: { name: string }) => schema.name)).toEqual(["analytics", "public"]);
    const refused = await dev("run-query", "DROP TABLE customers");
    expect(refused.exitCode).toBe(0);
    expect(refused.result).toMatchObject({ ok: false, error: { status: 409, code: "DESTRUCTIVE_STATEMENT" } });
    const failed = await dev("run-query", "SELECT nope FROM customers");
    expect(failed.result).toMatchObject({ ok: false, error: { status: 400, code: "QUERY_FAILED", sqlstate: "42703", message: expect.stringContaining('column "nope" does not exist') } });
  });
});
