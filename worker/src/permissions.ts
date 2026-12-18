/**
 * The authz actions the worker asks `/authz` for, for the user who created a query explorer action,
 * at the link's NRN: `read` for describe-database and run-query (durable or ephemeral), `read` and
 * `write` for run-statement. They are the link's own permissions unless the worker's environment
 * names others:
 *
 *   SQL_BROWSER_PERMISSION_READ   (default `service:link:read`)
 *   SQL_BROWSER_PERMISSION_WRITE  (default `service:link:write`)
 *
 * A set value must be an authz action name; anything else (empty, blanks, another shape) stops the
 * worker at startup, so no action is ever checked against a name nobody can hold.
 */

/** The permission names each kind of query explorer action is checked against. */
export interface LinkPermissions {
  read: string;
  write: string;
}

export const PERMISSION_READ = "SQL_BROWSER_PERMISSION_READ";
export const PERMISSION_WRITE = "SQL_BROWSER_PERMISSION_WRITE";

/** With neither variable set: the link's own permissions. */
export const DEFAULT_PERMISSIONS: Readonly<LinkPermissions> = { read: "service:link:read", write: "service:link:write" };

/** An authz action name: lowercase segments joined by `:`. */
export const PERMISSION_NAME = /^[a-z0-9_-]+(:[a-z0-9_-]+)*$/;
export const PERMISSION_NAME_MAX = 60;

/** A permission setting the worker cannot use: the worker does not start. */
export class PermissionConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionConfigError";
  }
}

function permissionOf(env: Record<string, string | undefined>, name: string, fallback: string): string {
  const value = env[name];
  if (value === undefined) return fallback;
  if (value.length > PERMISSION_NAME_MAX || !PERMISSION_NAME.test(value)) {
    throw new PermissionConfigError(`${name}=${JSON.stringify(value)} is not an authz action name (lowercase letters, digits, "_" and "-" in segments joined by ":", at most ${PERMISSION_NAME_MAX} characters)`);
  }
  return value;
}

/** The permissions the worker's environment configures; a value it cannot use throws PermissionConfigError. */
export function configuredPermissions(env: Record<string, string | undefined>): LinkPermissions {
  return { read: permissionOf(env, PERMISSION_READ, DEFAULT_PERMISSIONS.read), write: permissionOf(env, PERMISSION_WRITE, DEFAULT_PERMISSIONS.write) };
}
