/**
 * The health check's settings, from the worker's environment. Each limit has a maximum: a setting can
 * lower what a check may ask of a database, or raise it a little, never remove the limit. A value the
 * worker cannot use stops it at startup.
 *
 *   SQL_BROWSER_HEALTH                        `on` (default) or `off`: every check is refused as HEALTH_DISABLED
 *   SQL_BROWSER_PERMISSION_HEALTH             what the action's creator must hold at the link's NRN
 *   SQL_BROWSER_HEALTH_STATEMENT_TIMEOUT_MS   one query's time
 *   SQL_BROWSER_HEALTH_LOCK_TIMEOUT_MS        how long a query waits for a lock
 *   SQL_BROWSER_HEALTH_BUDGET_MS              after this long, no new section starts
 *   SQL_BROWSER_HEALTH_MAX_CONCURRENT         checks at once, on different databases
 *   SQL_BROWSER_HEALTH_DAILY_LIMIT            checks of one database per UTC day
 */

/** The limits and their defaults; `max` is the most a setting may ask for. */
export const HEALTH_LIMITS = {
  statementTimeoutMs: { name: "SQL_BROWSER_HEALTH_STATEMENT_TIMEOUT_MS", default: 3_000, min: 100, max: 5_000 },
  lockTimeoutMs: { name: "SQL_BROWSER_HEALTH_LOCK_TIMEOUT_MS", default: 300, min: 10, max: 1_000 },
  budgetMs: { name: "SQL_BROWSER_HEALTH_BUDGET_MS", default: 10_000, min: 1_000, max: 12_000 },
  maxConcurrent: { name: "SQL_BROWSER_HEALTH_MAX_CONCURRENT", default: 2, min: 1, max: 4 },
  dailyLimit: { name: "SQL_BROWSER_HEALTH_DAILY_LIMIT", default: 500, min: 1, max: 2_000 },
} as const;

export type HealthLimits = Record<keyof typeof HEALTH_LIMITS, number>;

export const DEFAULT_HEALTH_LIMITS = Object.fromEntries(Object.entries(HEALTH_LIMITS).map(([key, limit]) => [key, limit.default])) as HealthLimits;

export const HEALTH_SWITCH = "SQL_BROWSER_HEALTH";
export const PERMISSION_HEALTH = "SQL_BROWSER_PERMISSION_HEALTH";
/**
 * The authz action for reading a database's contents from its link. It is not the one the query explorer's actions
 * ask for in this worker (`service:link:read`, LINK_PERMISSION), which would open the check to everyone who can see
 * the link: a person may run a query and be refused a check.
 */
export const DEFAULT_HEALTH_PERMISSION = "service:query-explorer:read";

/** An authz action name: lowercase segments joined by `:`. */
const PERMISSION_NAME = /^[a-z0-9_-]+(:[a-z0-9_-]+)*$/;
const PERMISSION_NAME_MAX = 60;

export interface HealthSettings {
  enabled: boolean;
  permission: string;
  limits: HealthLimits;
}

/** A health setting the worker cannot use: the worker does not start. */
export class HealthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HealthConfigError";
  }
}

/** Every limit inside its range; a value out of it, or that is not an integer, throws HealthConfigError. */
export function checkHealthLimits(limits: HealthLimits): HealthLimits {
  for (const key of Object.keys(HEALTH_LIMITS) as Array<keyof HealthLimits>) {
    const { name, min, max } = HEALTH_LIMITS[key];
    if (!Number.isInteger(limits[key]) || limits[key] < min || limits[key] > max) throw new HealthConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return limits;
}

export function configuredHealth(env: Record<string, string | undefined>): HealthSettings {
  const enabled = env[HEALTH_SWITCH] ?? "on";
  if (enabled !== "on" && enabled !== "off") throw new HealthConfigError(`${HEALTH_SWITCH} must be "on" or "off"`);
  const permission = env[PERMISSION_HEALTH] ?? DEFAULT_HEALTH_PERMISSION;
  if (permission.length > PERMISSION_NAME_MAX || !PERMISSION_NAME.test(permission)) throw new HealthConfigError(`${PERMISSION_HEALTH} is not an authz action name (lowercase letters, digits, "_" and "-" in segments joined by ":", at most ${PERMISSION_NAME_MAX} characters)`);
  const limits = { ...DEFAULT_HEALTH_LIMITS };
  for (const key of Object.keys(HEALTH_LIMITS) as Array<keyof HealthLimits>) {
    const value = env[HEALTH_LIMITS[key].name];
    // Digits only: Number() would take "" as 0 and "1e4" as 10000.
    if (value !== undefined) limits[key] = /^[0-9]+$/.test(value) ? Number(value) : Number.NaN;
  }
  return { enabled: enabled === "on", permission, limits: checkHealthLimits(limits) };
}
