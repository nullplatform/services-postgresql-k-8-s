import { describe, expect, test } from "bun:test";
import { DEFAULT_PERMISSIONS, PermissionConfigError, configuredPermissions } from "../src/permissions";

// The permission names the query explorer's actions are checked against, as the worker's environment
// configures them (permissions.ts). How each handler asks for them is in its own tests.

describe("configured permissions", () => {
  test("with neither variable set: the link's own permissions", () => {
    expect(configuredPermissions({})).toEqual({ read: "service:link:read", write: "service:link:write" });
    expect(DEFAULT_PERMISSIONS).toEqual({ read: "service:link:read", write: "service:link:write" });
  });

  test("each variable replaces its own name only", () => {
    expect(configuredPermissions({ SQL_BROWSER_PERMISSION_READ: "example:explorer:read" })).toEqual({ read: "example:explorer:read", write: "service:link:write" });
    expect(configuredPermissions({ SQL_BROWSER_PERMISSION_WRITE: "example:explorer:write" })).toEqual({ read: "service:link:read", write: "example:explorer:write" });
    expect(configuredPermissions({ SQL_BROWSER_PERMISSION_READ: "example_1:explorer-a:read", SQL_BROWSER_PERMISSION_WRITE: "write" })).toEqual({ read: "example_1:explorer-a:read", write: "write" });
  });

  test("a name of exactly 60 characters is taken", () => {
    const name = `example:${"a".repeat(52)}`;
    expect(name).toHaveLength(60);
    expect(configuredPermissions({ SQL_BROWSER_PERMISSION_READ: name }).read).toBe(name);
  });

  test.each([
    ["empty", ""],
    ["blanks", "   "],
    ["blanks around a name", " service:link:read "],
    ["uppercase", "Service:Link:Read"],
    ["an empty segment", "service::read"],
    ["a trailing colon", "service:link:"],
    ["a leading colon", ":service:link:read"],
    ["a dot", "service.link.read"],
    ["a wildcard", "service:link:*"],
    ["a list", "service:link:read,service:link:write"],
    ["61 characters", `example:${"a".repeat(53)}`],
  ])("%s refuses, naming the variable", (_name, value) => {
    for (const variable of ["SQL_BROWSER_PERMISSION_READ", "SQL_BROWSER_PERMISSION_WRITE"]) {
      expect(() => configuredPermissions({ [variable]: value })).toThrow(PermissionConfigError);
      expect(() => configuredPermissions({ [variable]: value })).toThrow(`${variable}=`);
    }
  });
});
