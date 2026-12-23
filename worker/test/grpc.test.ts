import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type PluginTestClient, startPluginProcess } from "@nullplatform/plugin/testing";

// The worker as the provisioner's agent runs it: src/index.ts without any SQL_BROWSER_* setting,
// started with the agent's cookie and driven over its gRPC protocol, the bash entrypoint a fixture.
// The bash results are what worker-bridge v2.0.7 answers for the same runs (its execute() result
// through the SDK's gRPC server): data `{ exitCode, stdout, stderr }`, error "", exit_code 0,
// error_code "", and nothing streamed. The query explorer's actions are left alone: no request to
// the platform, and bash never runs.

const FIXTURE = resolve(import.meta.dir, "fixtures/entrypoint");
let plugin: PluginTestClient;
let dir: string;
let ranLog: string;
// A platform that counts what it is asked: a worker that leaves an action alone asks nothing.
let requests = 0;
let platform: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "sql-worker-grpc-"));
  ranLog = join(dir, "ran");
  platform = Bun.serve({ port: 0, fetch: () => (requests++, new Response("{}", { status: 500 })) });
  plugin = await startPluginProcess(resolve(import.meta.dir, "../src/index.ts"), {
    env: {
      NP_PACKAGE_NAME: "postgres-db",
      NP_SCOPE_ENTRYPOINT: FIXTURE,
      NP_SERVICE_PATH: "/app/pkg/postgres-db",
      NP_OVERRIDES_PATH: "/o/a,/o/b",
      FIXTURE_INHERITED: "from-the-worker",
      FIXTURE_LOG: ranLog,
      // An API key and a platform that answers: only the missing resolver keeps the actions from running.
      NP_API_KEY: "agent-key",
      NP_API_URL: `http://127.0.0.1:${platform.port}`,
      SQL_BROWSER_RESOLVER: "",
      SQL_BROWSER_DEV_DATABASE_URL: "",
    },
  });
});

afterAll(() => {
  plugin?.stop();
  platform?.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const ran = () => (existsSync(ranLog) ? readFileSync(ranLog, "utf8").split("\n").filter(Boolean).length : 0);

describe("over the agent's gRPC protocol, without a connection resolver", () => {
  test("a service action runs bash; the result is worker-bridge's", async () => {
    const document = { notification: { action: "service:action:create", slug: "create-database", service: { id: "svc-1", specification: { slug: "postgres-db" } } } };
    const before = ran();
    const response = await plugin.execute(document);
    expect(ran()).toBe(before + 1);
    expect(response.result).toEqual({
      success: true,
      data: {
        exitCode: 0,
        stdout: `args=--service-path=/app/pkg/postgres-db --overrides-path=/o/a --overrides-path=/o/b\ncontext=${JSON.stringify(document)}\ninherited=from-the-worker\n`,
        stderr: "warning on stderr\n",
      },
      error: "",
      errorCode: "",
      exitCode: 0,
    });
    // Started, then the result: nothing streamed, as the bridge streams nothing.
    expect(response.events.map((event) => Object.keys(event).find((key) => event[key as keyof typeof event]))).toEqual(["started", "result"]);
  });

  test("a failing entrypoint: the bridge's error text; the streams reach the agent as output", async () => {
    const response = await plugin.execute({ notification: { action: "link:action:create", fixture: "fail" } });
    expect(response.result).toMatchObject({ success: false, error: "warning on stderr\nhelm upgrade failed\n", errorCode: "ENTRYPOINT_FAILED", exitCode: 1 });
    const streamed = response.events.flatMap((event) => (event.output ? [event.output] : []));
    expect(streamed.map((output) => output.stdout).join("")).toContain("args=--service-path=/app/pkg/postgres-db");
    expect(streamed.map((output) => output.stderr).join("")).toContain("helm upgrade failed");
  });

  test("a silent failure says the exit code", async () => {
    const response = await plugin.execute({ notification: { action: "service:action:create" }, fixture: "silent-fail" });
    expect(response.result).toMatchObject({ success: false, error: "entrypoint exited 7", errorCode: "ENTRYPOINT_FAILED", exitCode: 1 });
  });

  test("the query explorer's three link actions are left alone: no request, and bash never runs", async () => {
    const before = ran();
    for (const slug of ["describe-database", "run-query", "run-statement"]) {
      const response = await plugin.execute({ notification: { id: `act-${slug}`, action: "service:action:create", slug, status: "pending", parameters: {}, specification: { id: "as-1", slug }, link: { id: "lnk-1" } } });
      expect(response.result).toMatchObject({ success: true, exitCode: 0 });
      expect(JSON.parse((response.result?.data as { stdout: string }).stdout)).toMatchObject({ action_id: `act-${slug}`, status: "ignored", code: "SQL_BROWSER_NOT_CONFIGURED" });
    }
    expect(ran()).toBe(before);
    expect(requests).toBe(0);
  });

  test("an execution refused with `error` is still a delivered command: the agent gets the answer as text, not a failure", async () => {
    const response = await plugin.execute({ notification: { id: "act-1", action: "service:action:execute", requested_by: "u-1", specification: { id: "as-1", slug: "run-query" }, link: { id: "lnk-1" } } });
    expect(response.result).toEqual({ success: true, data: { stdout: '{"error":{"code":"SQL_BROWSER_NOT_CONFIGURED"}}' }, error: "", errorCode: "", exitCode: 0 });
    expect(requests).toBe(0);
  });

  test("the service's own custom link actions still run bash", async () => {
    const before = ran();
    const response = await plugin.execute({ notification: { id: "act-9", action: "service:action:create", slug: "run-ddl-query", type: "custom", specification: { id: "as-9", slug: "run-ddl-query" }, link: { id: "lnk-1" } } });
    expect(response.result).toMatchObject({ success: true, exitCode: 0, data: { exitCode: 0 } });
    expect(ran()).toBe(before + 1);
  });
});
