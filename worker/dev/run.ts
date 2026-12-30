/**
 * DEVELOPMENT ONLY: runs one link action through the real worker (src/index.ts, exec mode) against
 * the local database of dev/.env, with nullplatform replaced by a stand-in that lives for this one run.
 *
 *   bun dev/run.ts describe-database
 *   bun dev/run.ts run-query "SELECT * FROM customers ORDER BY id" 5
 *   bun dev/run.ts describe-health full
 *   bun dev/run.ts run-statement "INSERT INTO notes (body) VALUES ('x')" write
 *
 * The stand-in answers what the worker asks the platform: the token exchange, the action, the link
 * (active) and its action specifications (the service's, see actionsDir), authz (granted), and the
 * worker's PATCHes, merged as service-api merges them (a read's end replaces its results). It grants everything: it proves the worker's
 * path, not anyone's permissions.
 *
 * A read is synchronous, so it runs as its execute call does: the action is `pending` with the
 * parameters given here and, in `results`, a fresh reply key (`execution_input`) and when the execution
 * expires (`execution_expires_at`), and the worker gets a
 * `service:action:execute` delivery with identifiers only. run-statement is durable: the action is `pending`
 * and the worker gets its `service:action:create` notification.
 *
 * Printed: a read's sealed answer opened with the private key of the reply key, as the plugin opens
 * it (`{ ok, data }` or `{ ok: false, error }`; the worker's answer as it is when nothing is sealed);
 * for run-statement, the action's status and results.
 * Set SQL_BROWSER_DEV_WORKER to run another build of the worker (e.g. `./dist/worker`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { syncTimeoutMs } from "../src/protocol";
import { type Sealed, createReplyKey, openSealed } from "../src/seal";
import { actionsDir, DEV_DATABASE_URL as NAME, devDatabaseUrl, root } from "./database-url";

const [slug, sql, extra] = process.argv.slice(2);
if (slug !== "describe-database" && slug !== "describe-health" && slug !== "run-query" && slug !== "run-statement") {
  console.error('usage: bun dev/run.ts describe-database | describe-health full|locks | run-query "<sql>" [limit] | run-statement "<sql>" write|destructive');
  process.exit(2);
}

const databaseUrl = devDatabaseUrl();
if (!databaseUrl) {
  console.error(`${NAME} is not set and dev/.env does not exist: run dev/setup.sh`);
  process.exit(2);
}

const NRN = "organization=1:account=1:namespace=1:application=1";
const ACTION = "0b661fa7-b995-4010-9a60-5861ac957ba4";
const LINK = "dev-link-1";
const LINK_SPECIFICATION = "dev-link-specification-1";
const specification = { ...JSON.parse(readFileSync(join(actionsDir, `${slug}.json.tpl`), "utf8")), id: `dev-${slug}` };
const USER = "dev-user";
const client = createReplyKey();
const read = slug !== "run-statement";
const parameters: Record<string, unknown> =
  slug === "describe-database" ? {} : slug === "describe-health" ? { scope: sql ?? "full" } : slug === "run-query" ? { sql, ...(extra === undefined ? {} : { limit: Number(extra) }) } : { sql, kind: extra ?? "write" };
const action: { id: string; link_id: string; status: string; specification_id: string; created_by: string; parameters: Record<string, unknown>; results: Record<string, unknown> } = {
  id: ACTION,
  link_id: LINK,
  status: "pending",
  specification_id: specification.id,
  created_by: USER,
  parameters,
  // A read as its execute call leaves it: with the call's execution_input, until it expires.
  results: read ? { execution_input: { reply_key: client.replyKey }, execution_expires_at: new Date(Date.now() + syncTimeoutMs(specification)).toISOString() } : {},
};
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const merge = (into: Record<string, unknown>, from: Record<string, unknown>): Record<string, unknown> => {
  for (const [key, value] of Object.entries(from)) into[key] = isObject(value) && isObject(into[key]) ? merge(into[key] as Record<string, unknown>, value) : value;
  return into;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const platform = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/token") return json({ access_token: "dev-token", expires_in: 3600 });
    if (pathname === `/link/${LINK}`) return json({ id: LINK, status: "active", service_id: "dev-service", specification_id: LINK_SPECIFICATION, entity_nrn: NRN, attributes: {} });
    if (pathname === `/link_specification/${LINK_SPECIFICATION}/action_specification`) return json({ results: [specification] });
    if (pathname === `/link/${LINK}/action/${ACTION}`) {
      if (request.method === "PATCH") {
        const report = (await request.json()) as { status?: string; results?: Record<string, unknown> };
        if (report.status) action.status = report.status;
        // The end of a read replaces what its execution stored.
        if (read && report.status !== "in_progress") action.results = report.results ?? {};
        else if (report.results) merge(action.results, report.results);
      }
      return json(action);
    }
    if (pathname === "/authz") return json({ granted: true });
    return json({ message: `the stand-in platform has no ${request.method} ${pathname}` }, 404);
  },
});

const link = { id: LINK, specification: { id: LINK_SPECIFICATION, slug: "database-user" } };
const document = read
  ? { notification: { id: ACTION, action: "service:action:execute", type: "custom", entity_nrn: NRN, created_by: USER, requested_by: USER, execution_expires_at: action.results.execution_expires_at, specification: { id: specification.id, slug }, link, service: { id: "dev-service" } } }
  : { notification: { id: ACTION, action: "service:action:create", slug, status: "pending", type: "custom", parameters, specification: { id: specification.id, slug }, link, service: { id: "dev-service" }, user: { id: 1 }, entity_nrn: NRN } };
const command = process.env.SQL_BROWSER_DEV_WORKER?.split(" ") ?? [process.execPath, join(root, "src/index.ts")];
const worker = Bun.spawn(command, {
  cwd: root,
  env: { PATH: process.env.PATH ?? "", [NAME]: databaseUrl, NP_API_URL: `http://127.0.0.1:${platform.port}`, NP_API_KEY: "dev-key", NP_ACTION_CONTEXT: JSON.stringify(document) },
  // A read's answer is the worker's stdout; run-statement's is a summary without the statement, not what this prints.
  stdout: "pipe",
  stderr: "inherit",
});
const [output, exitCode] = await Promise.all([new Response(worker.stdout).text(), worker.exited]);
await platform.stop(true);

/** The read's answer: what the worker's route wrote on stdout (`{ sealed }` or `{ error, sealed? }`), or the worker's own output when it has none. */
function answerOf(text: string): unknown {
  try {
    const parsed = JSON.parse(text) as { data?: { stdout?: unknown } };
    return typeof parsed.data?.stdout === "string" ? JSON.parse(parsed.data.stdout) : parsed;
  } catch {
    return { output: text };
  }
}

if (read) {
  const answer = answerOf(output) as { sealed?: Sealed };
  console.log(JSON.stringify(answer.sealed ? openSealed(answer.sealed, client.privateKey, ACTION) : answer, null, 2));
} else {
  console.log(JSON.stringify({ status: action.status, results: action.results }, null, 2));
}
process.exit(exitCode);
