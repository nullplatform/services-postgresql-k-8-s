import { describe, expect, test } from "bun:test";
import { ConnectionConfigError, configuredResolver, createDevResolver, createPostgresDbResolver, parseDatabaseUrl, type ResolverPlatform } from "../src/connection";
import { PlatformError, type Link, type Service } from "../src/platform";
import { CommandError } from "../src/protocol";

// A distinctive value: no message may contain it.
const PASSWORD = "s3cr3t-Example-0001";

/** nullplatform as the resolver reads it: one service, its specification, and the link with its secrets. Every read is recorded. */
function fakePlatform({ service, slug = "postgres-db", secretLink }: { service: Service; slug?: string | null; secretLink: Link }) {
  const seen: string[] = [];
  const platform: ResolverPlatform = {
    async getService(id) {
      seen.push(`service ${id}`);
      return service;
    },
    async getSpecification(id) {
      seen.push(`specification ${id}`);
      return slug === null ? { id } : { id, slug };
    },
    async getLink(id, { secrets = true } = {}) {
      seen.push(secrets ? `link ${id} +secrets` : `link ${id}`);
      return secretLink;
    },
  };
  return { platform, seen };
}
const NO_PLATFORM = fakePlatform({ service: { id: "svc-0" }, secretLink: { id: "lnk-0" } }).platform;

const refusal = (work: () => unknown): ConnectionConfigError => {
  try {
    work();
  } catch (error) {
    if (error instanceof ConnectionConfigError) return error;
    throw error;
  }
  throw new Error("expected a ConnectionConfigError");
};

describe("connection: the development URL", () => {
  test("names where and as whom to connect", () => {
    expect(parseDatabaseUrl(`postgresql://browser_ro:${PASSWORD}@127.0.0.1:55440/shop`)).toEqual({ host: "127.0.0.1", port: 55440, database: "shop", user: "browser_ro", password: PASSWORD, ssl: false });
    expect(parseDatabaseUrl(`postgres://app:${PASSWORD}@db.example.invalid/orders`)).toEqual({ host: "db.example.invalid", port: 5432, database: "orders", user: "app", password: PASSWORD, ssl: false });
  });

  test("percent-encoded parts are decoded", () => {
    expect(parseDatabaseUrl("postgresql://my%40user:p%40ss%2Fw%3Ard@host/my%20db")).toMatchObject({ user: "my@user", password: "p@ss/w:rd", database: "my db" });
  });

  test("sslmode is disable (plain TCP) or verify-full (verified TLS); nothing in between is guessed at", () => {
    expect(parseDatabaseUrl(`postgresql://u:${PASSWORD}@host/db?sslmode=disable`).ssl).toBe(false);
    expect(parseDatabaseUrl(`postgresql://u:${PASSWORD}@host/db?sslmode=verify-full`).ssl).toBe(true);
    for (const mode of ["require", "prefer", "allow", "verify-ca", "", "true"]) {
      const error = refusal(() => parseDatabaseUrl(`postgresql://u:${PASSWORD}@host/db?sslmode=${mode}`));
      expect(error.message).toBe(`SQL_BROWSER_DEV_DATABASE_URL has sslmode=${mode}; this worker takes disable or verify-full`);
    }
  });

  test("a URL the worker cannot read whole is refused, and never quoted", () => {
    const invalid = [
      "not a url",
      `mysql://u:${PASSWORD}@host/db`,
      `postgresql://u:${PASSWORD}@host`,
      `postgresql://u:${PASSWORD}@host/`,
      `postgresql://u:${PASSWORD}@host/a/b`,
      `postgresql://:${PASSWORD}@host/db`,
      "postgresql://u@host/db",
      `postgresql://u:${PASSWORD}@host/db?options=-c%20statement_timeout%3D0`,
      `postgresql://u:${PASSWORD}@host/db?sslmode=disable&application_name=x`,
    ];
    for (const url of invalid) {
      const error = refusal(() => parseDatabaseUrl(url));
      expect(error.message).toStartWith("SQL_BROWSER_DEV_DATABASE_URL ");
      expect(error.message).not.toContain(PASSWORD);
    }
  });
});

describe("connection: the resolver the worker starts with", () => {
  test("the development resolver answers the same connection for every link, each its own copy", async () => {
    const resolve = createDevResolver(`postgresql://browser_ro:${PASSWORD}@127.0.0.1:55440/shop`);
    const first = await resolve({ id: "lnk-1", attributes: { host: "elsewhere" } });
    const second = await resolve({ id: "lnk-2" });
    expect(first).toEqual({ host: "127.0.0.1", port: 55440, database: "shop", user: "browser_ro", password: PASSWORD, ssl: false });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  test("SQL_BROWSER_DEV_DATABASE_URL selects it", async () => {
    const configured = configuredResolver({ SQL_BROWSER_DEV_DATABASE_URL: `postgresql://browser_ro:${PASSWORD}@127.0.0.1:55440/shop` }, NO_PLATFORM);
    expect(configured.name).toBe("dev");
    expect((await configured.resolve({ id: "lnk-1" })).database).toBe("shop");
  });

  test("with no resolver configured there is none: the worker is told why", () => {
    for (const env of [{}, { SQL_BROWSER_DEV_DATABASE_URL: "" }, { DATABASE_URL: `postgresql://u:${PASSWORD}@host/db` }]) {
      const error = refusal(() => configuredResolver(env, NO_PLATFORM));
      expect(error.message).toStartWith("no connection resolver is configured");
      expect(error.message).toContain("SQL_BROWSER_DEV_DATABASE_URL");
      expect(error.message).toContain("SQL_BROWSER_RESOLVER=postgres-db");
    }
  });

  test("an invalid development URL is refused when the worker starts, not at the first request", () => {
    expect(refusal(() => configuredResolver({ SQL_BROWSER_DEV_DATABASE_URL: `postgresql://u:${PASSWORD}@host/db?sslmode=require` }, NO_PLATFORM)).message).not.toContain(PASSWORD);
  });
});

describe("connection: links of the in-cluster PostgreSQL service", () => {
  // As the service's scripts leave them: write_service_outputs on the service, write_link_outputs on the link.
  const service: Service = { id: "svc-1", specification_id: "spec-1", attributes: { hostname: "db.example.internal", port: 5432, dbname: "appdb", k8s_secret_name: "x", helm_release_name: "y" } };
  const verified: Link = { id: "lnk-1", status: "active", service_id: "svc-1", attributes: { username: "app_user", password: null, permisions: { read: true, write: false, admin: false } } };
  const secretLink: Link = { ...verified, attributes: { ...verified.attributes, password: PASSWORD } };

  const failure = async (work: Promise<unknown>): Promise<CommandError | PlatformError> => {
    try {
      await work;
    } catch (error) {
      if (error instanceof CommandError || error instanceof PlatformError) return error;
      throw error;
    }
    throw new Error("expected a refusal");
  };

  test("the address comes from the service, the user and password from the link, over plain TCP", async () => {
    const { platform, seen } = fakePlatform({ service, secretLink });
    expect(await createPostgresDbResolver(platform)(verified)).toEqual({ host: "db.example.internal", port: 5432, database: "appdb", user: "app_user", password: PASSWORD, ssl: false });
    // The secret read is the last one, after the service is known to be a PostgreSQL one.
    expect(seen).toEqual(["service svc-1", "specification spec-1", "link lnk-1 +secrets"]);
  });

  test("the published package's specification (np-postgres-db) opens the same way", async () => {
    const { platform, seen } = fakePlatform({ service, slug: "np-postgres-db", secretLink });
    expect(await createPostgresDbResolver(platform)(verified)).toEqual({ host: "db.example.internal", port: 5432, database: "appdb", user: "app_user", password: PASSWORD, ssl: false });
    expect(seen).toEqual(["service svc-1", "specification spec-1", "link lnk-1 +secrets"]);
  });

  test("a link of any other service is refused before its secrets are read", async () => {
    for (const slug of ["aws-s3-bucket", "rds-postgres-db", "np-postgres-db-x", "postgres", null]) {
      const { platform, seen } = fakePlatform({ service, slug, secretLink });
      const error = await failure(createPostgresDbResolver(platform)(verified));
      expect(error).toMatchObject({ status: 422, code: "SERVICE_NOT_SUPPORTED" });
      expect(seen).not.toContain("link lnk-1 +secrets");
    }
    const { platform, seen } = fakePlatform({ service: { ...service, specification_id: undefined }, secretLink });
    expect(await failure(createPostgresDbResolver(platform)(verified))).toMatchObject({ code: "SERVICE_NOT_SUPPORTED" });
    expect(seen).toEqual(["service svc-1"]);
  });

  test("a service or a link that is not written yet is not ready", async () => {
    const incomplete: Service[] = [
      { ...service, attributes: undefined },
      { ...service, attributes: { ...service.attributes, hostname: "" } },
      { ...service, attributes: { ...service.attributes, port: "5432" } },
      { ...service, attributes: { ...service.attributes, dbname: undefined } },
    ];
    for (const candidate of incomplete) {
      const { platform, seen } = fakePlatform({ service: candidate, secretLink });
      expect(await failure(createPostgresDbResolver(platform)(verified))).toMatchObject({ status: 409, code: "LINK_NOT_READY" });
      expect(seen).not.toContain("link lnk-1 +secrets");
    }
    for (const attributes of [undefined, { password: PASSWORD }, { username: "app_user" }, { username: "app_user", password: "" }]) {
      const { platform } = fakePlatform({ service, secretLink: { ...verified, attributes } });
      const error = await failure(createPostgresDbResolver(platform)(verified));
      expect(error).toMatchObject({ status: 409, code: "LINK_NOT_READY" });
      expect(error.message).not.toContain(PASSWORD);
    }
    const { platform } = fakePlatform({ service, secretLink });
    expect(await failure(createPostgresDbResolver(platform)({ id: "lnk-1", status: "active" }))).toMatchObject({ status: 409, code: "LINK_NOT_READY" });
  });

  test("a masked password is the worker's key lacking the permission, not a pending link", async () => {
    const { platform } = fakePlatform({ service, secretLink: verified });
    expect(await failure(createPostgresDbResolver(platform)(verified))).toMatchObject({ status: 500, code: "PLATFORM" });
  });

  test("SQL_BROWSER_RESOLVER=postgres-db selects it; an unknown name, or both settings at once, refuse", async () => {
    const { platform } = fakePlatform({ service, secretLink });
    const configured = configuredResolver({ SQL_BROWSER_RESOLVER: "postgres-db" }, platform);
    expect(configured.name).toBe("postgres-db");
    expect((await configured.resolve(verified)).database).toBe("appdb");
    expect(refusal(() => configuredResolver({ SQL_BROWSER_RESOLVER: "mysql" }, platform)).message).toContain("SQL_BROWSER_RESOLVER=mysql");
    const both = refusal(() => configuredResolver({ SQL_BROWSER_RESOLVER: "postgres-db", SQL_BROWSER_DEV_DATABASE_URL: `postgresql://u:${PASSWORD}@host/db` }, platform));
    expect(both.message).toContain("both set");
    expect(both.message).not.toContain(PASSWORD);
  });
});
