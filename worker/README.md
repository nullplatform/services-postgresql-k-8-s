# worker: the query explorer, and the service's bash entrypoint

The services/postgresql-k8s image's worker ([`../Dockerfile`](../Dockerfile) compiles it in): one process, on
[`@nullplatform/plugin`](https://www.npmjs.com/package/@nullplatform/plugin) 0.4.0, that the controlplane agent spawns
and drives over gRPC. It lets the dashboard's query explorer run SQL against the PostgreSQL database behind a service
link, and runs the postgres-db bash entrypoint for every other command, as worker-bridge does. **Every query explorer
operation is a link action** of that link (a custom action of the link specification, `database-user` of `postgres-db`):
the plugin creates it, service-api notifies the agent, the agent hands it to this worker, and the worker reports on the
action itself. No catalog specification, entity or execution is involved. The link action flow and the sealed results
are the same as the S3 browser worker's. The two reads are synchronous link actions: executed by the plugin and
answered in that call, their result never stored (see [below](#the-reads-are-synchronous-srcsyncactionts)).

The same link also has a **health check**, the action `describe-health`: who blocks whom, the tables, the indexes and their
counters. It is synchronous only, with its own permission, connection and limits (see [The health check](#the-health-check-srchealthts)).

It answers five routes, tried in order:

| Route ([`src/plugin.ts`](src/plugin.ts)) | Takes | Does |
|---|---|---|
| `sync-action` ([`src/syncAction.ts`](src/syncAction.ts)) | every `action: "service:action:execute"` delivery: a sync `describe-database` or `run-query`, or a `describe-health` | reads the database READ ONLY and answers on stdout, **sealed** to the reply key the execute call stored on the action; claims the action and ends it, with no result |
| `health` | any other notification whose `specification.slug` is `describe-health` | nothing: `ignored` (`ACTION_IS_SYNC`), without a request |
| `read-action` ([`src/readAction.ts`](src/readAction.ts)) | a link action whose `specification.slug` is `describe-database` or `run-query` | reads the database READ ONLY and stores the answer on the action, **sealed** to the requester; leaves a sync one alone |
| `run-statement` ([`src/statement.ts`](src/statement.ts)) | a link action whose `specification.slug` is `run-statement` | runs one write, committed, and stores what it did (never rows) |
| `execute` ([`src/bridge.ts`](src/bridge.ts)) | everything else: the postgres-db service and link actions, any other command | on the service's pin, the **postgres-db bash entrypoint**, run exactly as worker-bridge v2.0.7 runs it ([The bash route](#the-bash-route)); on the query explorer's pin, nothing: `ignored` (`SQL_BROWSER_ONLY`) |

The first matches by its action alone and the next three by `specification.slug` alone. The reads, the health check and
`run-statement` run only on a worker with a connection resolver (`SQL_BROWSER_RESOLVER`, see [Two pins of one image](#two-pins-of-one-image)); a worker
without one answers the last two of those `ignored` (`SQL_BROWSER_NOT_CONFIGURED`) and an execution `{ error: { code:
"SQL_BROWSER_NOT_CONFIGURED" } }`, without a single request. One of those two without a string `id` or a `link.id` is
answered `ignored` by its route without a request. None of the four ever reaches bash, and a worker with a resolver
runs no bash at all. What the two durable routes hand the agent (their stdout) is a summary: `{ action_id, status:
success | failed | ignored, code?, message }`, never the statement, the rows or the database's words. The sync
route's stdout is its sealed answer (see [below](#the-reads-are-synchronous-srcsyncactionts)).

```
src/index.ts       environment → resolver (or none) → createWorker → main (describe, exec or gRPC serve)
src/plugin.ts      definePlugin: the five routes; keeps the delivered document for the bash route
src/syncAction.ts  the reads as sync actions: verified against service-api, answered on stdout, sealed
src/bridge.ts      the bash entrypoint: worker-bridge's command line, environment and answer
src/readAction.ts  describe-database and run-query: verify, claim, authz, run, seal, report
src/statement.ts   run-statement: verify, claim (with settle), authz, run, report
src/seal.ts        sealed results v1 (X25519 + HKDF-SHA256 + AES-256-GCM)
src/protocol.ts    the read actions' parameters and limits, CommandError
src/classify.ts    what a statement does (read, write, destructive), for both routes
src/platform.ts    nullplatform: the link action (GET, PATCH), the link, its action specifications, authz
src/connection.ts  THE SEAM: resolveConnection(link) → { host, port, database, user, password, ssl }
src/postgres.ts    PostgreSQL: the read-only transaction, the row and size caps, the errors
src/health.ts      describe-health: the queries, the sections, the answer
src/healthDatabase.ts   its connection: the limits, the cancel, one check at a time per database
src/healthSettings.ts   its settings, each with a maximum
src/maskQuery.ts   a session's query without its values
src/cells.ts       what a value becomes in JSON, and type names
test/fixtures/     a stand-in bash entrypoint for the bash route's tests
dev/               the local database (setup.sh, seed.sql), a local runner (run.ts), a local platform (serve.ts)
                   and the health check on each PostgreSQL version (test-health.sh)
```

## The bash route

On the service's pin (no connection resolver), for every command that is not one of the query explorer's link
actions, [`src/bridge.ts`](src/bridge.ts) does what
the worker of the `public.ecr.aws/nullplatform/scopes/worker-bridge:2.0.7` image (the agent's worker bridge) does:

- runs `bash $NP_SCOPE_ENTRYPOINT --service-path=$NP_SERVICE_PATH`, plus one `--overrides-path=<path>` per entry of the
  comma-separated `NP_OVERRIDES_PATH` (defaults `/app/entrypoint`, `/app`, none; the image sets the first two to
  `postgres-db/entrypoint/entrypoint` and `postgres-db` under `/app/pkg`);
- with the worker's environment as it started, plus `NP_ACTION_CONTEXT` = the delivered document (the
  `{ "notification": … }` wrapper and anything beside it, re-serialized from the parsed JSON: same JSON, not
  necessarily the same bytes; a shell's single quotes around it are already gone);
- no timeout and no cancellation;
- mirrors the entrypoint's stdout and stderr to the worker's own (to stderr only in exec mode, where stdout is the answer);
- answers `{ exitCode, stdout, stderr }` on exit 0. Over gRPC that is the bridge's result: `success: true`, that JSON as
  `data`, empty `error`/`error_code`, `exit_code: 0`, nothing streamed (`test/grpc.test.ts`).

Where the SDK (0.4.0) shapes the answer (its gRPC failure carries no data):

| Case | Answer |
|---|---|
| exit ≠ 0 | `success: false`, no `data`, `error` = last 4000 chars of stderr (else stdout, else `entrypoint exited N`), `exit_code: 1`, `error_code: ENTRYPOINT_FAILED`; stdout and stderr streamed as output events, so the agent's `stdOut`/`stdErr` still carry them |
| `Capabilities` | always `action` (the agent only logs it) |
| `--describe` | the SDK's manifest (`name`, `slug`, `version`, `components: []`, `runs`) plus the bridge's `command_types` and `agent` |
| a payload that is not a JSON object | refused by the SDK (`MISSING_CONTEXT`); the agent only sends JSON objects (it parses the action context first) |

`NP_PACKAGE_NAME` (default `worker`; the image sets `postgres-db`) and `NP_PACKAGE_VERSION` (default `0.0.0`) name the
package.

## Two pins of one image

The service and the query explorer share the image `public.ecr.aws/nullplatform/services/postgresql-k8s`. An agent that
runs both pins it twice, as two workers with their own settings:

| Pin | Settings | Runs |
|---|---|---|
| the service's (provisioner) | no `SQL_BROWSER_*` setting | the postgres-db service and link actions, through bash. The query explorer's three actions are left alone (`ignored`, `SQL_BROWSER_NOT_CONFIGURED`): no request, no bash |
| the query explorer's | `SQL_BROWSER_RESOLVER=postgres-db`, and an API key that can read link secrets | the three link actions and `describe-health`, and nothing else: any other command its channel delivers is left alone (`ignored`, `SQL_BROWSER_ONLY`): no request, no bash |

Each pin gets its commands from its own agent channel: the query explorer's filters `specification.slug` in
`describe-database`, `run-query`, `run-statement` and `describe-health`, and the service's excludes them (see
[Attaching it to nullplatform](#attaching-it-to-nullplatform)). One of the three that reaches the service's pin is
left alone there, and any other command that reaches the query explorer's pin is left alone there: each pin runs only
its own commands, whatever its channel delivers. The query explorer's pin never runs the entrypoint, so it needs none
of the service's cluster permissions: its identity needs only the network path to the databases and to nullplatform.

## Flow

```
plugin ── POST /link/{id}/action { specification_id, parameters: { …, reply_key } } ──▶ service-api (pending)
service-api ── notification (source service) ──▶ agent channel (specification.slug in the three) ──▶ agent ──▶ this worker
worker ── GET the action, the link and its action specifications; PATCH in_progress + claim; GET /authz ──▶ service-api
worker ── resolveConnection(link) ──▶ PostgreSQL
worker ── PATCH success | failed, results { claim, sealed, error.code } ──▶ service-api
plugin ── polls GET /link/{id}/action/{actionId} until it ended; opens `sealed` with its private key
```

The notification only says WHICH action to run: its `id` and `link.id` (and `specification.slug`, for routing). The
action and its parameters are read back from service-api with the agent's key, never cached, and its specification from
the link specification's action specifications, cached for an hour and read again, once, before an action is left alone
for its specification, so one created or changed since is found; the envelope's own `parameters` are ignored. An
approval configured on `service:action:create` holds the action in `pending_create`; the worker leaves it alone and runs
it on the notification that follows the approval (`pending`).

## The reads are synchronous (`src/syncAction.ts`)

`describe-database` and `run-query` declare
`"annotations": { "execution": "sync", "persist_result": false, "timeout_ms": 20000 }`. Their parameters hold no
`reply_key`. A sync action is executed and answered in one call, and runs at most once; with `persist_result: false` its
result is never stored. service-api notifies nobody when one reaches `pending` (at once, or after its approval). Its
creator executes it, from any tab and at any later time, with a key pair made for that one call:

```
plugin ── POST /link/{id}/action { specification_id, parameters } ──▶ service-api: pending | pending_create (approval)
plugin ── POST /link/{id}/action/{actionId}/execute { execution_input: { reply_key } } ──▶ service-api: the creator?
          still pending, held for this execution (one at a time): results { execution_input, execution_expires_at }
service-api ── notification (source service), sync, one responder, response not stored ──▶ agent ──▶ this worker
worker ── GET the action, the link and its action specifications; GET /authz ──▶ service-api
worker ── resolveConnection(link); a turn on the database
worker ── PATCH in_progress (the claim) ──▶ service-api: the parameters and the reply key
worker ── the read ──▶ PostgreSQL (READ ONLY, as below)
worker ── PATCH success | failed { error: { code } } (the close) ──▶ service-api
worker ── stdout { sealed } | { error: { code }, sealed? } ──▶ agent ──▶ service-api
service-api ── 200, the action at its status, with that answer as its results ──▶ plugin
```

`reply_key` is an X25519 public key in base64url without padding (`^[A-Za-z0-9_-]{43}$`). service-api never reads inside
`execution_input`: it serves it on the action, verbatim, and in its answer to the claim, where the worker reads the key.
The close replaces it: an action that ended stores `{}`, or `{ error: { code } }` when it failed.

A top-level `error` object in the answer makes it a failure; anything else is the result, which service-api checks
strictly against the specification's `results.schema`. The reads' schema requires `sealed` (`v`, `epk`, `iv`, `ct`) and
refuses any other key at both levels, so an answer that was not sealed is refused (`invalid_output`). The answer is text
on the worker's stdout: for the SDK and the agent, one with `error` is still a command that succeeded.

The worker moves the action, as a durable one: `in_progress` right before the read runs, `success` or `failed` before it
answers. What stops an execution before that leaves the action `pending`, and its creator can execute it again with a
new key pair and no new approval:

| Before the claim | The action | Codes |
|---|---|---|
| the delivery does not match the action, or the action is not to be run | left as it is | `BAD_REQUEST` (a malformed delivery, or no usable reply key), `ACTION_NOT_PENDING`, `NOT_ACTION_CREATOR`, `NOT_A_READ_ACTION`, `ACTION_NOT_SYNC`, `ALREADY_TAKEN` |
| another execution may go through | left `pending` | `WORKER_BUSY`, `EXECUTION_EXPIRED`, `LINK_NOT_READY`, `LINK_NOT_FOUND`, `NOT_FOUND`, `FORBIDDEN`, `PERMISSION_CHECK_FAILED`, `NO_CREDENTIALS`, `PLATFORM`, `WORKER` |
| service-api refuses the claim (409): another run has the action, or the execution's time is over | as service-api has it | `CLAIM_LOST` |
| every execution would be refused the same way | claimed and ended `failed` | `BAD_REQUEST` (the parameters), `LINK_ACCESS_DENIED`, `WRITE_STATEMENT`, `DESTRUCTIVE_STATEMENT`, `SERVICE_NOT_SUPPORTED` |

After the claim every failure ends the action `failed`.

The delivery carries identifiers only (`id`, `link.id`, `specification.slug`, `created_by`, `requested_by`, the
specification ids and slugs, and `execution_expires_at`, which tells the action's executions apart), never the parameters nor the execution input. Per delivery, failing closed:

1. Every `action: "service:action:execute"` is the `sync-action` route's, whatever its slug: none reaches a durable
   route. A delivery without a well-formed action id, link id, slug or `requested_by` is `BAD_REQUEST`, with no call.
   The execution (action id and `execution_expires_at`) is taken in this process before the first await
   (`ALREADY_TAKEN`).
2. `GET /link/{id}/action/{id}`, never cached: the action is this link's and `pending` (`ACTION_NOT_PENDING`: a delivery
   repeated after the first claimed the action is refused here); its `created_by` is the delivery's `requested_by`
   (`NOT_ACTION_CREATOR`).
3. Its specification is one of the link specification's reads, the slug the delivery names (`NOT_A_READ_ACTION`), and
   declares `execution: sync` and `persist_result: false` (`ACTION_NOT_SYNC`). The link specification's action
   specifications are cached for an hour; when the cached list does not hold the specification as such it is read
   again, once, before either refusal, so one created or changed since is found. The link is active or updating
   (`LINK_NOT_READY`); the execution that holds the action is the delivery's, its `results.execution_expires_at` the
   very string delivered (`EXECUTION_EXPIRED`: a late delivery never runs a later execution), with a usable
   `results.execution_input.reply_key` (`BAD_REQUEST`).
4. The parameters follow the read's rules, `/authz` grants `service:link:read` to the creator, the link's connection
   resolves and the statement classifies as a read.
5. The claim: with a turn on the database in hand and before the connection opens,
   `PATCH { status: in_progress }`, each try given up after 5 s. service-api accepts it once, and only until
   `execution_expires_at` on its own clock, so a late or repeated delivery runs nothing. What it answers holds the
   reply key the answer is sealed to and the parameters the read runs with: others than the ones checked in step 4 are
   `BAD_REQUEST`, and nothing runs. A claim with no clear answer (no answer in time, a cut connection, a 5xx) may have
   been stored, so the action is read again, for as long as the database step's time lasts: `in_progress` with the
   delivery's `execution_expires_at`, the claim is this one and the read runs with that action's parameters and reply
   key; `pending` with it, it is claimed again (a 409 then may be the first claim, stored late: the action is read once
   more); anything else is `CLAIM_LOST`. If the action cannot be read, nothing runs (`PLATFORM`), and it stays
   `in_progress` if the claim was stored. Any other 4xx, or a 409 on a first claim, is not tried again.
6. The database exactly as a durable read (READ ONLY, the same caps). Its limits sit under the 20 s timeout: 3 s to
   connect, 10 s of `statement_timeout`. service-api stops waiting after the specification's `timeout_ms` (15 s when it
   names none), which the worker counts from the delivery's arrival on its own clock: it never compares it with
   service-api's. The database step, the wait for a turn and the claim included, gets what is left of it, less 2 s for
   the close and 2 s for the answer to travel back: 16 s of the 20 s, less steps 2 to 4. With nothing left by then the
   read is `EXECUTION_EXPIRED`; with no turn while it lasts, or one that comes with less than 100 ms left,
   `WORKER_BUSY`; neither claims the action or touches the database. Once connected, `statement_timeout` is what is
   left when that is less than its 10 s, so the statement does not go on in the server after the read was stopped; with
   less than 100 ms left the statement is not sent. Both are `QUERY_TIMEOUT`.
7. The answer is sealed (seal v1, bound to the action id) to the action's reply key. The plugin opens it with the
   private half of that key pair and then drops it.
8. The close: `PATCH { status: success }`, or `{ status: failed, results: { error: { code } } }`, never anything of the
   answer. One with no answer in 2 s, or a 5xx, is tried again after 0.2 s, then 0.4, 0.8 and every second, until 2 s
   before that time is up; a 4xx is not. The read never runs again. If the action cannot be closed, the worker
   logs it and answers all the same.

`error.code` is the worker's own (`QUERY_FAILED`, `WRITE_STATEMENT`, …), always `^[A-Z][A-Z0-9_]{0,63}$`. A refusal in
steps 1–3, or of the claim, carries the code alone; from step 4 on, the details (the database's words, SQLSTATE,
position) are only in `sealed`, never beside the code. Both durable routes leave an action whose
specification is `sync` alone, its result persisted or not (`ACTION_IS_SYNC`, `ignored`, nothing written). A read whose
specification is not `sync` still runs through the durable route below.

## The actions

All three are `custom` and never retried (`retryable: false`), and all three run in parallel (`parallelize: true`), so
several actions of one link do not wait for each other. That includes `run-statement`: with `parallelize: false`, one
write waiting for its approval (or left `in_progress`) would block every other write of the link. PostgreSQL already runs concurrent statements safely, each in its own
transaction; what parallel writes give up is an order between them, which an approval never guaranteed anyway. Their specifications are
[`postgres-db/specs/links/database-user/actions/`](../postgres-db/specs/links/database-user/actions); every parameter schema refuses fields it does not
declare. As sync actions the reads take no `reply_key` parameter: the key comes with the execute call. A read
whose specification is not sync declares `reply_key` among its parameters, which is where the durable route below
reads it.

In the worker, at most `SQL_BROWSER_MAX_CONCURRENT_REQUESTS` (8) of them hold a connection at once, whatever the link:
the others wait their turn, in order of arrival, for as long as one request may take (the deadline: the connect
timeout, two statement timeouts and 5 s, 28 s by default). One that gets no turn by then fails with `WORKER_BUSY`
without touching the database. A request's own deadline starts once it has its turn. A sync read waits and
runs no longer than its execution has left ([above](#the-reads-are-synchronous-srcsyncactionts), step 6).

### `describe-database` — no parameters

Sealed `data`:

```
{ engine: "postgresql", database, schemas: [{ name, tables: [{ name, kind: "table" | "view", columns: [{ name, type, nullable }] }] }], truncated }
```

- User schemas only: not `information_schema`, nor any `pg_*` schema (`pg_catalog`, `pg_toast`, temporary ones).
- `table` is an ordinary or partitioned table; `view` is a view or materialized view. Foreign tables are not listed.
- `type` is the type's `pg_type.typname` (`int4`, `text`, `timestamptz`, `_text` for `text[]`), the same names
  `run-query` gives its columns.
- Ordered by schema, table, then the column's position.
- At most **200 tables** and **3000 columns in total**; `truncated: true` when either cap cut it.
- A schema with no table or view is not listed. Tables are listed whether or not the role may read them.

### `run-query` — `{ sql, limit? }`

`sql`: required, not blank, at most 20000 characters, sent to the database exactly as written. `limit`: integer 1–1000,
default 200. A statement that writes is refused before the database sees it, with the code the plugin offers
`run-statement` for: `WRITE_STATEMENT` (only adds: run it with kind `write`) or `DESTRUCTIVE_STATEMENT` (changes or
removes data: kind `destructive`). A read the database refuses as a write (a function with side effects) is
`DESTRUCTIVE_STATEMENT` too.

Sealed `data`:

```
{ columns: [{ name, type }], rows: Cell[][], row_count, truncated, cut_cells, elapsed_ms, command }      Cell = string | number | boolean | null
```

| Value | Cell |
|---|---|
| SQL `NULL` | `null` |
| `bool` | `true` / `false` |
| `int2`, `int4` | number |
| `float4`, `float8` | number; `NaN`, `Infinity`, `-Infinity` stay text |
| `int8`, `numeric` | text: no digit is lost |
| dates, timestamps, intervals | the text PostgreSQL returns (it depends on the session's `TimeZone` and `DateStyle`) |
| `json`, `jsonb` | the document without the whitespace between its tokens; nothing is re-parsed |
| `bytea` | `\x…` hex (the transaction sets `bytea_output = 'hex'`) |
| arrays and everything else | PostgreSQL's text form (`{1,2,NULL}`, `[1,5)`, a uuid, an enum label) |

- A text cell longer than 2000 characters is cut to its first 2000 and ends with `…`. **`cut_cells`** lists every cut
  cell as `[row, column, length]` (its place in `rows`, both from 0, and the whole text's length in characters).
- `columns[].type`: the built-in name by OID; a type the worker does not know by OID is named by one extra `pg_type` read
  in the same transaction; the numeric OID as a string only if `pg_type` has no such row.
- **Row cap**: at most `limit + 1` rows are fetched (through a portal, in batches of 100); the extra row only sets
  `truncated`. A statement that must compute everything first (a sort, an aggregate) still does, within the timeout.
- **Size cap**: the rows take at most 512 KiB of JSON (`src/postgres.ts`); then the whole sealed plaintext must fit
  512 KiB (`SEALED_MAX_BYTES`): rows are dropped from the end, with `truncated: true`, until it does
  (`readAction.ts` `fitRows`). An answer whose columns alone do not fit is `RESULT_TOO_LARGE`.
- **Row size on the wire**: one row may take at most `SQL_BROWSER_ROW_MAX_BYTES` (4 MiB) as the database sends it.
  The driver holds a row whole until its last byte arrives, so the size cap above, checked on the parsed row, comes
  too late for one very large row; the bytes are counted on the socket instead, reset at every message the driver
  reads, and past the cap the connection is dropped with `RESULT_TOO_LARGE`. Rows are read into the answer one at a
  time, so many long rows pass (cut to 2000 characters each); 4 MiB lets through a 2 MiB `bytea` (sent as hex) or
  4 MB of text per row.
- `command`: the verb of the command tag; `null` when the server sent none (the row limit stopped the statement first,
  or the statement was a comment alone).

### `run-statement` — `{ sql, kind: write | destructive }`

Not sealed (`src/statement.ts`): the declared `kind` is checked against the statement (`KIND_MISMATCH`
when it declares less than it does), the creator needs `service:link:read` **and** `service:link:write`, the action is
claimed with a token that is read back after 1 s (two deliveries do not both commit), and the results say what the
statement did: `{ command, rows_affected, row_count, truncated, elapsed_ms }` or `{ error: { code, message } }` with a
message the worker wrote (the SQLSTATE class and position; never the database's words). No rows are kept. Like the
reads, it runs at most once: an action that already has results is left alone (`ACTION_ALREADY_RUN`).

A write runs to its end before `COMMIT`. A read stops at `limit + 1` rows: the server never produces the rest, so
whatever those rows would call never runs. Stopped that way, `SELECT archive(id) FROM orders` would archive 51 orders
of 200. So once its 50 rows are read, a write reads every row left and drops it, and `command` and `rows_affected`
come from the statement's own end (`truncated: true` says rows were dropped). That reading is bounded
by the same statement timeout, deadline and row size on the wire; a statement stopped by any of them, or failing on a
later row, is rolled back whole, and its error says nothing was applied. A rollback does not undo what the statement
did outside its transaction, such as advancing a sequence (`nextval`) or writing to another database through an
extension.

## The health check (`src/health.ts`)

`describe-health` — `{ scope: full | locks }`. A synchronous action, verified, claimed, sealed and closed as the reads are;
it has no durable form. `locks` answers only who waits for whom; `full` adds the rest. The answer:

| Section | What it holds | At most |
|---|---|---|
| `locks` | the sessions that wait, on what and behind which ones (`pg_blocking_pids`); those sessions; every table and row lock (`all`, null when that list could not be read) | 50 waiting, 150 sessions, 200 locks |
| `server` | version, replica or not, since when the counters count, connections, autovacuum, pg_stat_statements | |
| `tables` | the largest by the catalog's estimate: sizes, rows, dead rows, scans, last vacuum and analyze, foreign keys with no index (read for tables over 100,000 rows; null when not read); its newest valid index, `index_set` and, from PostgreSQL 16, when it was last read whole | 300, and `total` |
| `indexes` | those that nothing read since the counters started, and the invalid ones: the invalid first, then the largest that keep no rule, then the largest that do (primary keys, unique ones); what creates again the first 20 that could be dropped | 100 |
| `database_size` | exact, or the catalog's estimate | |

Each section is `{ status: "ok", data, truncated? }` or `{ status: "unavailable", reason }`, with `reason` one of `timed_out`,
`locked`, `denied`, `skipped` (no time left to start it) or `failed`: one that fails does not take the others with it. An answer
past the sealed result's size loses its smallest tables and says `truncated`.

`counters.since` is the database's `stats_reset` or, when it has none, the one of `pg_stat_bgwriter`, which a crash moves together
with the counters; null when PostgreSQL says neither. `counters.source` says whose date it is. With `server`, usual from PostgreSQL
15, it is not the database's: one created or restored later has younger counters. Then `counters.seen` is the oldest vacuum,
analyze or, from 16, whole read that the database's own counters recorded: they have run at least since then. It is null when
there is none.

PostgreSQL keeps no date for an index. `newest_index` is the one with the highest oid, and `REINDEX CONCURRENTLY` gives a new
one: it is the last index created or rebuilt. `index_set` stands for the valid indexes other than the primary key, by
name, kind, columns, order and condition: a rebuild keeps it, a new or replaced index changes it, and it is null when there are none.

A session's `state_since` is null for another role's. In `blocked_by` and `all`, pid `0` is a prepared
transaction. Before PostgreSQL 14 `wait_seconds` is null.

**What it never does.** It reads the catalog and the statistics, never a table's rows, in a READ ONLY transaction that is
rolled back; every query is a constant. No grant is needed beyond connecting. PostgreSQL hides another role's state and
query, and so does the answer (`query_hidden`). The role's own queries come without their values
([`src/maskQuery.ts`](src/maskQuery.ts)): strings and numbers are `?`, comments are dropped, a utility statement is its verb
alone, and a text that cannot be read with certainty is not shown (one with a no-break space outside a literal, for instance). The log holds ids, section names, codes and
milliseconds.

**What keeps it light on a database in trouble** ([`src/healthDatabase.ts`](src/healthDatabase.ts)):

- one check at a time per database, two at once in all; the next is refused as `WORKER_BUSY` instead of waiting. It has its
  own connections: the query explorer's turns are not touched;
- `statement_timeout` 3 s and `lock_timeout` 300 ms, no parallel workers, no JIT. After 10 s no new section starts;
- sizes are the catalog's estimates first; only 20 tables get their exact size and 20 indexes their definition, one
  statement each, and three in a row that cannot be had end it;
- when the caller has no time left, or the agent cancels, the statement in flight is cancelled on the server (a PostgreSQL
  cancel request) and then the connection closes. From PostgreSQL 14 the server also ends by itself the statement of a worker that
  died. Over TLS no cancel request is sent, since it would travel in clear: the server's own check and
  `statement_timeout` end the statement;
- one attempt to connect, and 500 checks per database and UTC day. The count is in this process's memory: a restart sets it to
  zero, and each replica has its own.

On PostgreSQL 16 a full check of a database with 20,000 tables took 0.1 to 0.3 s and about 11,000 to 27,000 page reads, nearly all
from memory, with none to four indexes per table.

| Code | When | The action |
|---|---|---|
| `WORKER_BUSY` | another check of this database runs, or two of others | stays `pending`: execute it again |
| `DAILY_LIMIT_REACHED` | the database had its checks of the day | stays `pending` |
| `HEALTH_DISABLED` | `SQL_BROWSER_HEALTH=off` | stays `pending` |
| `LINK_ACCESS_DENIED` | its creator lacks `SQL_BROWSER_PERMISSION_HEALTH` at the link's NRN | `failed` |
| `BAD_REQUEST` | `scope` is not one of the two | `failed` |
| `ROLE_NOT_SUPPORTED` | the link connects as a superuser | `failed` |
| `TOO_MANY_CONNECTIONS` | the server has no connection left (SQLSTATE `53300`) | `failed` |
| `DATABASE_UNREACHABLE` | nothing answered, it refused the link's user, or the connection was lost | `failed` |
| `QUERY_TIMEOUT` | the whole check did not end in time | `failed` |

**The permission** is `service:query-explorer:read` unless `SQL_BROWSER_PERMISSION_HEALTH` names another. It is narrower than
`service:link:read`, which the query explorer's reads ask for and nearly everyone who sees the link holds: a person may run a query
and be refused a check. `/authz` answers that nobody holds an action it does not know, so
name one only once it exists there.

## The read actions, step by step (`src/readAction.ts`)

1. **Matched** by `specification.slug`, with an action `id` and a `link.id` (`[A-Za-z0-9-]{1,64}` each). An id this
   process is already running is left alone (`ALREADY_TAKEN`).
2. **Verified** from service-api, in this order; any miss leaves the action alone (`ignored`, no PATCH), for a later
   notification to find:
   - `GET /link/{id}/action/{id}` is `pending` (`ACTION_NOT_PENDING`; `pending_create` is an approval not done yet);
   - `GET /link/{id}` (without secrets) names a specification (`LINK_NOT_READY`), whose action specifications
     (`GET /link_specification/{id}/action_specification`, cached 1 h) hold the action's `specification_id` as
     `describe-database` or `run-query` (`NOT_A_READ_ACTION`);
   - the link is `active` or `updating` (`LINK_NOT_READY`);
   - the action has no `results` yet (`ACTION_ALREADY_RUN`). A run leaves its claim, or a refusal, in `results`, and
     service-api merges results key by key, so no later PATCH removes them: an action that ran and was set back to
     `pending` is never run again, and nothing is sealed to a new `reply_key`.
3. **Refused before the claim**, the same way by any run: the action fails with `results.error.code` only.
   - `BAD_REQUEST`: parameters outside the specification (`src/protocol.ts`, the same rules as the schema), or a
     `reply_key` that is not one canonical 32-byte X25519 public key or is a low-order point (`src/seal.ts`).
   - `LINK_ACCESS_DENIED`: the action names no `created_by`.
4. **Claimed**, lightly: `PATCH { status: in_progress, results: { claim: <random uuid> } }`. No settle and read-back
   (run-statement has one): a duplicate read is harmless, and only the run whose claim is still stored reports (6).
5. **Run**: the creator must hold **`service:link:read`** at the link's `entity_nrn` (`GET /authz?nrn=&action=&user_id=`,
   never cached; `LINK_ACCESS_DENIED`, or `PERMISSION_CHECK_FAILED` when the check cannot be made). service-api lets
   anyone with `service:action:create` on the link create the action, so this check is the worker's. Then
   `resolveConnection(link)`, whose password the scrubber knows from then on, and the database.
6. **Reported**: the answer, or the error, is sealed to `reply_key`. The action is read again and PATCHed only if it is
   still `in_progress` with this run's claim (else `CLAIM_LOST`, nothing written):
   - `{ status: success, results: { sealed }, messages: ["the query ran; the result is sealed to the requester"] }`;
   - `{ status: failed, results: { error: { code }, sealed }, messages: ["run-query failed: <CODE>"] }`, where the
     sealed payload is `{ ok: false, error: { status, code, message, sqlstate?, position? } }` with the database's own
     message, SQLSTATE and position (only the requester can read them).
   - The read-back and the final PATCH are each tried again after 1, 3 and 9 seconds.
   - A final PATCH that service-api still answers with an error (too large, invalid) becomes `failed` with
     `REPORT_FAILED`, so the plugin is not left polling; one whose last try got no answer is not overwritten.
   - An action that still cannot be read back becomes `failed` with `REPORT_FAILED` too.

| Code | Where | When |
|---|---|---|
| `ACTION_NOT_PENDING`, `ACTION_ALREADY_RUN`, `NOT_A_READ_ACTION`, `LINK_NOT_READY`, `LINK_NOT_FOUND`, `NOT_FOUND`, `NO_CREDENTIALS`, `ALREADY_TAKEN`, `CLAIM_LOST` | agent summary only | left alone (`ignored`) |
| `BAD_REQUEST` | `results.error.code` | parameters or reply key refused, before the claim |
| `LINK_ACCESS_DENIED` | `results.error.code` | no creator (before the claim), or the creator lacks `service:link:read` |
| `PERMISSION_CHECK_FAILED` | `results.error.code` | `/authz` could not be asked |
| `WRITE_STATEMENT`, `DESTRUCTIVE_STATEMENT` | `results.error.code` | the statement writes: run it as `run-statement` with that kind |
| `QUERY_FAILED` | `results.error.code` | the database refused the statement (message, `sqlstate`, `position` sealed) |
| `SEVERAL_STATEMENTS` | `results.error.code` | more than one statement in the text |
| `QUERY_TIMEOUT`, `QUERY_CANCELED` | `results.error.code` | `statement_timeout`, a sync read's time running out, or a cancel on the server |
| `DATABASE_UNREACHABLE` | `results.error.code` | the connection could not be opened or was lost |
| `ROLE_NOT_SUPPORTED` | `results.error.code` | the link's database role is a superuser (a link with admin access): see [Read-only](#read-only-what-enforces-it-and-what-it-does-not-cover) |
| `ROLE_CHECK_FAILED` | `results.error.code` | the link's database role could not be checked, so nothing ran |
| `RESULT_TOO_LARGE` | `results.error.code` | the sealed plaintext would pass 512 KiB, or one row passed `SQL_BROWSER_ROW_MAX_BYTES` (4 MiB) as the database sent it (for `run-statement`, the statement was rolled back) |
| `WORKER_BUSY` | `results.error.code` | the worker was already running `SQL_BROWSER_MAX_CONCURRENT_REQUESTS` requests and none ended within the deadline; nothing ran (a sync read is still `pending`) |
| `REPORT_FAILED` | `results.error.code` | service-api refused the final report, or the action could not be read back before it |
| `WORKER`, `PLATFORM`, connection resolver codes | `results.error.code` | anything else after the claim |

## Sealed results v1 (`src/seal.ts`)

What is stored on a link action is readable by anyone with `service:action:read` on the link, and copied wherever
actions are copied (approvals that cover `service:action:create`, the lake). So a read's answer is encrypted to a key
only the browser tab that asked holds:

```
plugin:  sk_c = 32 random bytes (crypto.getRandomValues); reply_key = base64url(no pad)(X25519 public key of sk_c)
worker:  (sk_w, pk_w) = fresh X25519 key pair
         shared = X25519(sk_w, reply_key)                                       all-zero → BAD_REQUEST
         key    = HKDF-SHA256(ikm = shared, salt = pk_w || pk_c, info = "np-link-action-sealed/v1:" + action_id, 32)
         iv     = 12 random bytes
         ct     = AES-256-GCM(key, iv, UTF-8(JSON.stringify(payload)), aad = UTF-8(action_id)) || 16-byte tag
         sealed = { v: 1, epk: b64url(pk_w), iv: b64url(iv), ct: b64url(ct) }
payload: { ok: true, data } | { ok: false, error: { status, code, message, sqlstate?, position? } }
```

The plugin, the S3 worker and this worker implement the same format; `test/seal.test.ts` reproduces the shared test
vector byte for byte (client key 32 × `0x11`, worker key 32 × `0x22`, IV 12 × `0x33`). Bun's `node:crypto` passes it,
so no other library is used. The key and the AAD bind a sealed result to its action: copied onto another, it does not open.

**What stays in clear on a read action**, readable with `service:action:read` on the link:

- the parameters: the SQL text of `run-query`, its `limit` and, on a durable read, the `reply_key` (a public key:
  harmless). The SQL cannot be a secret parameter: service-api masks secrets on every `GET` of an action, so the worker
  could no longer read it back to verify it;
- on a sync read, `results.execution_input` while it runs (the `reply_key`), and `results.error.code` if it failed;
- `created_by`, the timestamps, the status, the claim token;
- a generic message (`run-query started`, `the query ran; the result is sealed to the requester`,
  `run-query failed: <CODE>`), and `results.error.code` when it failed.

The rows, the schema and the database's messages exist only inside `sealed`. A late or duplicate run seals to a key
the tab has already dropped, so its result is unreadable. Caps stay: 1000 rows (`limit + 1` fetched), 2000 characters
per cell, 512 KiB of sealed plaintext (about 683 KiB of base64url, under fastify's default 1 MiB body; the API gateway's
own limit is not verified). `run-statement` results are not sealed: they hold no rows.

Neither route logs a statement, a row or the database's words: a log line names the action, the code and, for
`QUERY_FAILED`, the SQLSTATE and position; the worker's own messages are scrubbed of the connection's password.

## Read-only: what enforces it, and what it does not cover

`run-query` is classified first (`src/classify.ts`), but what enforces read-only is the database. Every read runs on a
connection of its own:

```
BEGIN TRANSACTION READ ONLY; SET LOCAL statement_timeout = <budget>; SET LOCAL bytea_output = 'hex'
<the caller's statement, through the extended query protocol>
ROLLBACK
```

and the connection is closed, whatever happened. Before the caller's statement, inside that transaction, the worker
checks the role it connected as: **links with admin access are not supported by the explorer**. A role that is a
superuser, or a member of one, is refused with `ROLE_NOT_SUPPORTED` for all three actions, and a check that cannot be
made refuses too (`ROLE_CHECK_FAILED`); either way the statement does not run.

The transaction gives, with a test for each (`test/postgres.test.ts`, run as the **superuser** with the role check
turned off, so that only the transaction stands in the way):

- **Writes are refused by PostgreSQL**: `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, every `CREATE`/`ALTER`/`DROP`,
  `GRANT`, temporary tables, `COPY … FROM`, and writes hidden in a CTE, `SELECT … INTO`, `EXPLAIN ANALYZE` or a `DO` block.
- **One statement per request**: the extended protocol takes one, so `select 1; drop table x` is refused whole.
- **The transaction cannot be reopened for writing from inside a statement**.
- **Nothing carries over to the next request**: session settings, advisory locks and prepared statements die with the connection.
- **Bounded time and size**: `statement_timeout` (10 s by default, less when a sync read has less left), `limit + 1`
  rows, 512 KiB, 2000 characters per cell, 4 MiB per row on the wire. `COPY … TO STDOUT` is refused. A database that stops answering is dropped at the
  worker's own deadline.

What it does **not** protect against — **the real boundary is the database role the link connects as**: anything the
role may `SELECT` is readable; functions with side effects outside the database (`pg_terminate_backend`,
`pg_read_file`, `COPY … TO PROGRAM`, `dblink`) if the role is privileged enough; load (every request opens a
connection; there is no pool). Use a role with `CONNECT`, `USAGE` and `SELECT` only (as `browser_ro` in
`dev/seed.sql`); a replica is better still.

## Where the connection comes from: a seam, two resolvers

The routes call `resolveConnection(link) → { host, port, database, user, password, ssl }`
([`src/connection.ts`](src/connection.ts)). At most one resolver is configured:

- `SQL_BROWSER_RESOLVER=postgres-db` — links of the in-cluster PostgreSQL service: specification `postgres-db` (a copy
  registered from this repository) or `np-postgres-db` (the published package). The
  address comes from the service's attributes (`hostname`, `port`, `dbname`), the user from the link's (`username`
  and the secret `password`). Any other service is refused (`SERVICE_NOT_SUPPORTED`). The agent's API key needs to read
  link secrets. Plain TCP: the worker must run inside that cluster.
- `SQL_BROWSER_DEV_DATABASE_URL=postgresql://user:password@host[:port]/database[?sslmode=disable|verify-full]` — when
  set, **every link resolves to that one database**. The action is still verified; the link does not choose the
  database. Never in a customer organization; the worker logs a warning at startup.
- With neither, the worker is not the query explorer's: it starts, runs bash for every other command, and answers the
  three actions `ignored` (`SQL_BROWSER_NOT_CONFIGURED`) without a request, leaving them to the worker that runs them.
- With both, or a resolver name it does not have, or a development URL it cannot read, **the worker refuses to start**
  (exit 1, a message on stderr), whatever it was started for.

## Environment

| Variable | Meaning |
|---|---|
| `NP_API_KEY`, `NP_API_URL` | injected by the agent at spawn; the worker reads and reports on link actions, reads links, their action specifications and authz with them (bash gets them too) |
| `NP_SCOPE_ENTRYPOINT`, `NP_SERVICE_PATH`, `NP_OVERRIDES_PATH` | the bash route's entrypoint, `--service-path` and `--overrides-path`s (the image sets the first two) |
| `NP_PACKAGE_NAME`, `NP_PACKAGE_VERSION`, `NP_COMMAND_TYPES`, `NP_AGENT_SOURCES` | the package's name (default `worker`; the image sets `postgres-db`) and version; the bridge's manifest fields, printed by `--describe` |
| `SQL_BROWSER_RESOLVER` | `postgres-db`: the connection is read from the link and its service, and the worker runs only the query explorer's actions and `describe-health`. **Unset (and no development URL): this worker does not run the query explorer, leaves the three actions alone, and runs bash for everything else** |
| `SQL_BROWSER_DEV_DATABASE_URL` | development resolver: the one database every link opens |
| `SQL_BROWSER_STATEMENT_TIMEOUT_MS` | `statement_timeout` of each request, default 10000 (read only with a resolver) |
| `SQL_BROWSER_CONNECT_TIMEOUT_MS` | how long opening the connection may take, default 3000 (read only with a resolver) |
| `SQL_BROWSER_ROW_MAX_BYTES` | the most bytes one row may take as the database sends it, default 4194304 (read only with a resolver) |
| `SQL_BROWSER_MAX_CONCURRENT_REQUESTS` | requests that hold a connection at once, default 8; the rest wait their turn up to the deadline (read only with a resolver) |
| `SQL_BROWSER_HEALTH` | `on` (default) or `off`: `off` refuses every `describe-health` |
| `SQL_BROWSER_PERMISSION_HEALTH` | the authz action `describe-health` asks for, default `service:query-explorer:read` |
| `SQL_BROWSER_HEALTH_STATEMENT_TIMEOUT_MS` | `statement_timeout` of the health check, default 3000, 100 to 5000 |
| `SQL_BROWSER_HEALTH_LOCK_TIMEOUT_MS` | its `lock_timeout`, default 300, 10 to 1000 |
| `SQL_BROWSER_HEALTH_BUDGET_MS` | after this long no new section starts, default 10000, 1000 to 12000 |
| `SQL_BROWSER_HEALTH_MAX_CONCURRENT` | checks at once, on different databases, default 2, 1 to 4 |
| `SQL_BROWSER_HEALTH_DAILY_LIMIT` | checks of one database per UTC day, default 500, 1 to 2000 |

The health settings are read only with a resolver. The worker does not start with one it cannot use: another word, a name that is no
authz action, or a number out of its range.

On the query explorer's pin, the agent's key reads the action and PATCHes it (service-api asks `service:action:write` for a PATCH), reads the link
(and its secrets, for `postgres-db`), the link specification's action specifications, and `/authz`.

## Develop

```bash
bun install
dev/setup.sh        # the local database: container sql-browser-postgres, 127.0.0.1:55440, database shop; writes dev/.env
bun run test        # unit + integration against that database (the integration suites skip, saying why, without it; in CI they fail)
bun run typecheck
bun run lint
dev/test-health.sh  # the health check on PostgreSQL 13 to 17, each in a container of its own; `dev/test-health.sh 16` for one
```

Run one action through the real worker against the local database, with nullplatform replaced by a stand-in that lives
for that one run ([`dev/run.ts`](dev/run.ts): token, the action, the link and its action specifications, authz granted,
the worker's PATCHes merged). A read runs as its execute call does: the action `pending` with a fresh reply key
in `results.execution_input` until `execution_expires_at`, and a `service:action:execute` delivery. Its sealed answer is printed opened, as the plugin opens it:

```bash
bun dev/run.ts describe-database
bun dev/run.ts describe-health full                       # or: locks
bun dev/run.ts run-query "SELECT * FROM order_totals ORDER BY total DESC" 5
bun dev/run.ts run-statement "INSERT INTO …" write        # browser_ro cannot write: QUERY_FAILED (SQLSTATE 42501)
bun run build && SQL_BROWSER_DEV_WORKER=./dist/worker bun dev/run.ts run-query "SELECT 1"     # the compiled binary
```

Serve the query explorer plugin's real backend, with no organization ([`dev/serve.ts`](dev/serve.ts)): a stand-in for
service-api that stays up. It answers the plugin (a service's links, their applications, the link specification's action
specifications, `POST` and `GET` of link actions, and `POST …/execute` `{ execution_input }` for a sync read, which
answers the action, still `pending` when the worker did not claim it, and keeps none of its result) and, for each durable action created or
sync one executed, hands it to this worker, started once as the agent starts it (gRPC); it answers the worker's
own calls (token, action GET and PATCH, link, action specifications, authz). Parameters are validated against the service's action specifications, a non-active link is refused as
service-api refuses it (`Only active links can execute custom actions`), and a `run-statement` waits for the last one
to end. What could not be taken from code is marked `UNVERIFIED` in the file.

```bash
bun run dev:api                                   # http://127.0.0.1:55441, CORS for http://localhost:* pages
SQL_BROWSER_DEV_API_PORT=55450 bun run dev:api    # another port; SQL_BROWSER_* settings reach the worker
```

It serves one `postgres-db` service (`svc-shop-db`, the id the plugin harness uses) with four links: one that can be
queried, one still `creating`, one whose user lacks `service:link:read` (`LINK_ACCESS_DENIED`) and one on an application
the user does not reach (403). Actions live in memory. Point the query explorer plugin's development harness at it
with `?plugin=<the plugin's origin>&service=postgres-db&api=http://127.0.0.1:55441`. The health check's plugin sits on one
link: add `&link=0a6f2c1e-58c3-4f0b-9d57-1b1f6f3a4c01&open=link.section`.

`dev/seed.sql` builds `shop`: `public.customers` (60), `products` (40), `orders` (200), `order_items` (500), the view
`order_totals`, `analytics.daily_revenue` (14), and the role `browser_ro` (`CONNECT`, `USAGE`, `SELECT`).

## Attaching it to nullplatform

1. **The service's image** ([`../Dockerfile`](../Dockerfile): the worker compiled with `bun build --compile` on top of
   worker-bridge's runtime, whose `ENTRYPOINT ["worker"]` now starts it). The controlplane agent spawns it, dials it over
   gRPC and injects `NP_API_KEY`/`NP_API_URL`; exec'd with `NP_ACTION_CONTEXT` instead, it answers that one document on
   stdout. Every release publishes it to `public.ecr.aws/nullplatform/services/postgresql-k8s` with the release tag, and
   every push to a pull request as `beta/services/postgresql-k8s:test-<branch>-<short sha>`. Locally:
   `docker build -t postgresql-k8s .` from the repository root. Pin it twice, as in
   [Two pins of one image](#two-pins-of-one-image).
2. **The four action specifications** of [`postgres-db/specs/links/database-user/actions/`](../postgres-db/specs/links/database-user/actions) on the link
   specification (`database-user` of `postgres-db`). The publish stack (`postgres-db/publish`) does not register
   link action specifications yet (tofu-modules' `service_package_publish` publishes only service actions): they are
   created with `POST /link_specification/{id}/action_specification`.
3. **An agent channel** on source `service` whose filter routes `specification.slug` in `run-statement`, `run-query`,
   `describe-database`, `describe-health` to the query explorer's pin (`SQL_BROWSER_RESOLVER` set); the service's own channel excludes
   them (`specification.slug` `$nin` them). The reads' `service:action:execute` deliveries come on the same source and
   are synchronous with one responder: this has to be the only agent channel that matches them at the link's NRN.
   Change the channels before registering `describe-health`: an action nobody receives ends as `no_channel`.

### Approval rules

An approval rule on `service:action:create` is recommended for writes (`run-statement`), not for reads. A sync read is
answered only in the call that executes it, so one that waits for an approval does not run when it is approved: whoever
asked for it has to come back and execute it.

### Changing the reads to sync

A release of this repository does not apply the action specifications. Change them last, in this order:

1. service-api with sync actions. An older one drops the annotations with no error and the reads fail: after step 6,
   read the specifications back and check that `execution` is there.
2. The explorer's plugin that executes them, published and installed.
3. This worker, updated wherever the query explorer's pin runs.
4. One agent channel for each read: the service's own channel excludes their slugs, as above. Sync reads require
   it, since only one channel may answer them.
5. No read waiting for its approval: finish or cancel them. One created before the change has a `reply_key` parameter,
   which a sync read does not take, and would end `failed` (`BAD_REQUEST`).
6. The specifications of `describe-database` and `run-query`. Explorer pages already open need a reload.

To go back:

1. Finish or cancel the reads that wait for an approval or have not run: they have no `reply_key`, which an async read
   needs.
2. The specifications first, each in one update: without `execution`, `persist_result` and `timeout_ms`, and with the
   `reply_key` parameter and the results schema they had before. The worker needs no restart.
3. Only if needed, the worker and then the plugin: both also serve async reads.

## Known limits

- **The light claim of the reads.** Two deliveries in two processes can both run a read; only the one whose claim is
  stored last reports, and both seal to the same reply key, so the plugin reads one of them. If a run finishes before
  another's claim lands, the later claim moves the action back to `in_progress` and its own result replaces the first.
  Harmless for a read (one more query on the database); a compare-and-set on service-api (PATCH only from `pending`)
  would close it for both routes.
- **The SQL text is in clear on the action** (see [Sealed results v1](#sealed-results-v1-srcsealts)). A secret
  parameter would hide it from viewers, but service-api masks secrets on every `GET` of an action, so the worker could
  not read it back to verify it.
- **`describe-database` lists every table of the user schemas**, readable by the role or not.
- **`command` is `null` when the row limit stopped the statement**: PostgreSQL sends the tag only at the end.
- **Type names are `typname`** (`int4`, `_text`, `varchar`), in both reads.
- **`sql` length** is counted in UTF-16 units by the worker and in code points by a JSON Schema validator.
- **No pool** in the worker: one connection per request, at most `SQL_BROWSER_MAX_CONCURRENT_REQUESTS` at once, for
  every link together; a slow database can hold turns that requests on other links wait for.
- **The bash route acts on the envelope as delivered.** Give `agent:run_command` on this agent only to whoever manages
  every service and link it handles, as with worker-bridge.
- **Only the in-cluster `postgres-db` service has a resolver**; the RDS and Aurora services need their own resolver and
  TLS.
