import { describe, expect, test } from "bun:test";
import { PlatformError, createPlatform } from "../src/platform";

function recordingFetch(answer: (url: string) => Response = () => new Response(JSON.stringify({ id: "x" }), { status: 200 })) {
  const seen: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push(`${init?.method ?? "GET"} ${String(url)}`);
    if (String(url).endsWith("/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
    return answer(String(url));
  }) as typeof fetch;
  return { seen, fetchImpl };
}

describe("platform", () => {
  test("exchanges the API key once; a link read without secrets carries no secrets query, and is never cached", async () => {
    const { seen, fetchImpl } = recordingFetch();
    const client = createPlatform({ apiUrl: "https://api.test/", apiKey: "k", fetchImpl });
    await client.getLink("lnk-1", { secrets: false });
    await client.getLink("lnk-1", { secrets: false });
    await client.getLink("lnk-1");
    expect(seen).toEqual(["POST https://api.test/token", "GET https://api.test/link/lnk-1", "GET https://api.test/link/lnk-1", "GET https://api.test/link/lnk-1?include_secret_attributes=true"]);
  });

  test("reads the link action and asks authz about the user, neither cached; the action specifications are cached", async () => {
    const { seen, fetchImpl } = recordingFetch((url) => new Response(JSON.stringify(url.includes("/authz") ? { granted: true } : url.includes("/action_specification") ? { results: [{ id: "as-1", slug: "run-query" }] } : { id: "act-1", status: "pending" }), { status: 200 }));
    const client = createPlatform({ apiUrl: "https://api.test", apiKey: "k", fetchImpl });
    expect(await client.getLinkAction("lnk-1", "act-1")).toEqual({ id: "act-1", status: "pending" });
    await client.getLinkAction("lnk-1", "act-1");
    expect(await client.listLinkActionSpecifications("ls-1")).toEqual([{ id: "as-1", slug: "run-query" }]);
    await client.listLinkActionSpecifications("ls-1");
    expect(await client.isActionGranted("u-1", "service:link:read", "organization=1:account=2")).toBe(true);
    expect(seen.slice(1)).toEqual([
      "GET https://api.test/link/lnk-1/action/act-1",
      "GET https://api.test/link/lnk-1/action/act-1",
      "GET https://api.test/link_specification/ls-1/action_specification?limit=100",
      "GET https://api.test/authz?nrn=organization%3D1%3Aaccount%3D2&action=service%3Alink%3Aread&user_id=u-1",
    ]);
  });

  test("the action specifications read `fresh` skip the cache and replace what it holds", async () => {
    let annotations: Record<string, unknown> = {};
    const { seen, fetchImpl } = recordingFetch(() => new Response(JSON.stringify({ results: [{ id: "as-1", slug: "run-query", annotations }] }), { status: 200 }));
    const client = createPlatform({ apiUrl: "https://api.test", apiKey: "k", fetchImpl });
    expect(await client.listLinkActionSpecifications("ls-1")).toEqual([{ id: "as-1", slug: "run-query", annotations: {} }]);
    annotations = { execution: "sync", persist_result: false };
    // Cached: still what was read first.
    expect(await client.listLinkActionSpecifications("ls-1")).toEqual([{ id: "as-1", slug: "run-query", annotations: {} }]);
    expect(await client.listLinkActionSpecifications("ls-1", { fresh: true })).toEqual([{ id: "as-1", slug: "run-query", annotations }]);
    // And the cache now holds what the fresh read found.
    expect(await client.listLinkActionSpecifications("ls-1")).toEqual([{ id: "as-1", slug: "run-query", annotations }]);
    const list = "GET https://api.test/link_specification/ls-1/action_specification?limit=100";
    expect(seen.slice(1)).toEqual([list, list]);
  });

  test("reports on a link action with a PATCH of the report as it is; a refusal is a PlatformError", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/token")) return new Response(JSON.stringify({ access_token: "t" }), { status: 200 });
      bodies.push({ method: init?.method, url: String(url), body: JSON.parse(String(init?.body)) });
      return bodies.length === 1 ? new Response("{}", { status: 200 }) : new Response("request body is too large", { status: 413 });
    }) as typeof fetch;
    const client = createPlatform({ apiUrl: "https://api.test", apiKey: "k", fetchImpl });
    const report = { status: "in_progress" as const, results: { claim: "c-1" } };
    await client.updateLinkAction("lnk-1", "act-1", report);
    expect(bodies).toEqual([{ method: "PATCH", url: "https://api.test/link/lnk-1/action/act-1", body: report }]);
    const error = await client.updateLinkAction("lnk-1", "act-1", report).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlatformError);
    expect((error as Error).message).toContain("HTTP 413");
  });

  test("moving a link action answers the action as the PATCH left it; a refusal carries its HTTP status, and no answer in time is not a PlatformError", async () => {
    let answer: (signal?: AbortSignal | null) => Promise<Response> = async () => new Response(JSON.stringify({ id: "act-1", status: "in_progress" }), { status: 200 });
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) =>
      String(url).endsWith("/token") ? new Response(JSON.stringify({ access_token: "t" }), { status: 200 }) : answer(init?.signal)) as typeof fetch;
    const client = createPlatform({ apiUrl: "https://api.test", apiKey: "k", fetchImpl });
    const move = () => client.moveLinkAction("lnk-1", "act-1", { status: "in_progress" }, 20);
    expect(await move()).toEqual({ id: "act-1", status: "in_progress" });
    for (const status of [409, 503]) {
      answer = async () => new Response("no", { status });
      expect(await move().catch((e: unknown) => e)).toMatchObject({ name: "PlatformError", status, code: "PLATFORM" });
    }
    answer = (signal) => new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
    for (const call of [move, () => client.getLinkAction("lnk-1", "act-1", 20)]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toMatchObject({ name: "TimeoutError" });
      expect(error).not.toBeInstanceOf(PlatformError);
    }
  });

  test("only an explicit true is a grant", async () => {
    for (const body of [{ granted: false }, { granted: "true" }, {}]) {
      const { fetchImpl } = recordingFetch(() => new Response(JSON.stringify(body), { status: 200 }));
      expect(await createPlatform({ apiKey: "k", fetchImpl }).isActionGranted("u-1", "service:link:read", "organization=1")).toBe(false);
    }
  });

  test("a missing link is LINK_NOT_FOUND; without an API key nothing is asked", async () => {
    const missing = recordingFetch(() => new Response("{}", { status: 404 }));
    await expect(createPlatform({ apiKey: "k", fetchImpl: missing.fetchImpl }).getLink("lnk-9", { secrets: false })).rejects.toMatchObject({ status: 404, code: "LINK_NOT_FOUND" });
    const none = recordingFetch();
    const error = await createPlatform({ apiKey: "", fetchImpl: none.fetchImpl }).getLinkAction("lnk-1", "act-1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlatformError);
    expect(error).toMatchObject({ status: 500, code: "NO_CREDENTIALS" });
    expect(none.seen).toEqual([]);
  });
});
