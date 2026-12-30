/**
 * What the health check reads of a PostgreSQL database, and the answer it makes of it: who blocks
 * whom, the tables and indexes with their counters, the sizes. It answers facts; what counts as a
 * problem is the plugin's. healthDatabase.ts opens the connection and the READ ONLY transaction these
 * queries run in.
 *
 * Every query is a constant: nothing of the caller's reaches SQL. The only values are pids and oids that
 * an earlier query of the same check returned. An ordinary role reads all of it, with no grant on any
 * table. They ask the catalog and the counters, never a table's rows, and only three ask for a table's lock
 * for a moment (the exact sizes and an index's definition): those go one object per statement, for a few
 * objects, and give up at `lock_timeout`; until then the figures are the catalog's estimates.
 *
 * Each section runs in its own savepoint and fails alone: the answer says why (`unavailable`), and the
 * next one runs. The locks go first, since they are what a check in the middle of an incident is for.
 *
 * Another role's session is a pid, a role and its locks: PostgreSQL hides its state and its query from an
 * ordinary role. The text of the role's own sessions is masked (maskQuery.ts).
 */
import { maskQuery } from "./maskQuery";

/** What a check reads: everything, or only who blocks whom. */
export const HEALTH_SCOPES = ["full", "locks"] as const;
export type HealthScope = (typeof HEALTH_SCOPES)[number];

export type Unavailable = "timed_out" | "locked" | "denied" | "skipped" | "failed";
/** `truncated`: a cap cut the section's lists. */
export type Section<T> = { status: "ok"; data: T; truncated?: boolean } | { status: "unavailable"; reason: Unavailable };

export interface WaitingSession {
  pid: number;
  /** `row`: another transaction's row, or its turn for it. `table`: a lock on a whole table. */
  lock: "row" | "table" | "other";
  /** The table, with its schema; null when the lock names none. */
  table: string | null;
  mode: string;
  /** Null on PostgreSQL 13, which does not say. */
  wait_seconds: number | null;
  /** The pids it waits for (`pg_blocking_pids`): `0` is a prepared transaction; a pid may repeat. At most BLOCKERS_MAX. */
  blocked_by: number[];
}

export interface LockSession {
  pid: number;
  user: string;
  /** The session's role is the one the check connected as. */
  own: boolean;
  /** Opened by the query explorer. */
  explorer: boolean;
  /** `pg_stat_activity.state`; like the times below, null for another role's session. */
  state: string | null;
  state_seconds: number | null;
  /** The same moment, to the microsecond (`state_change`): with the pid, it names this stay in this state and no other. */
  state_since: string | null;
  transaction_seconds: number | null;
  /** Its last statement, without values (maskQuery.ts). */
  query: string | null;
  /** There is a query, and it is not shown: another role's, or a text that could not be masked with certainty. */
  query_hidden: boolean;
}

export interface HeldLock {
  /** `0`: a prepared transaction, as in `blocked_by`. */
  pid: number;
  user: string | null;
  table: string;
  mode: string;
  /** A row's lock, not the table's. */
  tuple: boolean;
  granted: boolean;
}

export interface Locks {
  waiting: WaitingSession[];
  /** The sessions that wait and the ones they wait for. */
  sessions: LockSession[];
  /** Every table and row lock; null when it could not be read. */
  all: HeldLock[] | null;
}

/** Since when the counters count, as far as PostgreSQL tells. */
export interface Counters {
  /** The database's last reset or, when it has none, the server's own statistics' (HEADER). Null when PostgreSQL says neither. */
  since: string | null;
  /** Whose date `since` is. With `server` the database may be newer than that, and its counters too. */
  source: "database" | "server" | null;
  /**
   * The oldest moment recorded in this database's own counters: they have run at least since then. Read only when `since` is not
   * the database's; null when they recorded none, or it could not be read.
   */
  seen: string | null;
}

export interface ServerFacts {
  version: string;
  version_num: number;
  replica: boolean;
  counters: Counters;
  connections: { used: number; max: number };
  autovacuum: boolean;
  track_counts: boolean;
  /** pg_stat_statements: loaded by the server, and created in this database. */
  query_stats: { loaded: boolean; extension: boolean };
}

export interface HealthTable {
  schema: string;
  name: string;
  kind: "table" | "materialized_view";
  partition: boolean;
  owner: string;
  /** The role the check connected as may alter it: it owns it, or belongs to its owner. */
  can_change: boolean;
  table_bytes: number;
  index_bytes: number;
  /** `estimate`: the catalog's figure, from the last vacuum or analyze. */
  size_source: "exact" | "estimate";
  /** The catalog's row count; null when the table was never counted. */
  row_estimate: number | null;
  live_rows: number;
  dead_rows: number;
  seq_scans: number;
  seq_rows_read: number;
  index_scans: number;
  /** When it was last read whole, by a query or to build an index; null before PostgreSQL 16, which does not say. */
  last_seq_scan: string | null;
  /**
   * Its newest valid index, by oid: PostgreSQL keeps no date for one. `REINDEX CONCURRENTLY` gives an index a new oid, so this is the
   * last one created or rebuilt. Null when it has none. `primary`: the primary key.
   */
  newest_index: { name: string; primary: boolean; scans: number } | null;
  /** Stands for its valid indexes but the primary key, by name and definition: a rebuild keeps it, a new or replaced index changes it. Null when it has none. */
  index_set: string | null;
  last_vacuum: string | null;
  last_analyze: string | null;
  autovacuum: boolean;
  /** Its foreign keys with no index that starts with their columns; null when they were not read. */
  unindexed_foreign_keys: Array<{ columns: string[]; references: string }> | null;
}

export interface HealthIndex {
  schema: string;
  name: string;
  table: string;
  owner: string;
  /** The catalog's estimate. */
  bytes: number;
  scans: number;
  valid: boolean;
  /** It keeps a rule: a primary key, a unique or exclusion constraint, a foreign key's target, a replica identity. */
  enforces: boolean;
  /** Part of a partitioned index: it cannot be dropped alone. */
  partition: boolean;
  foreign_key_to: string | null;
  /** What creates it again; null when it was not read. */
  definition: string | null;
}

export interface HealthAnswer {
  engine: "postgresql";
  scope: HealthScope;
  read_at: string;
  database: string;
  /** The role the check connected as. */
  user: string;
  /** Whose `own` sessions are: `link` when the role is the link's alone, `database` when links share it. */
  own_sessions: "link" | "database";
  locks: Section<Locks>;
  // The rest only with scope `full`.
  server?: Section<ServerFacts>;
  /** The TABLES_MAX largest, by the catalog's estimate; `total` counts them all. */
  tables?: Section<{ total: number; items: HealthTable[] }>;
  /** The indexes nothing read since the counters started, and the invalid ones: at most INDEXES_MAX, the invalid first, then the largest that keep no rule, then the largest that do. */
  indexes?: Section<{ items: HealthIndex[] }>;
  database_size?: Section<{ bytes: number; source: "exact" | "estimate" }>;
}

export const WAITING_MAX = 50;
export const BLOCKERS_MAX = 50;
export const SESSIONS_MAX = 150;
export const LOCKS_MAX = 200;
export const TABLES_MAX = 300;
export const INDEXES_MAX = 100;
/** How many tables get their exact size, and how many indexes their definition: one statement each. */
export const EXACT_MAX = 20;
/** The foreign keys are read for tables with more rows than this: a full read of a smaller one is cheap. */
export const FOREIGN_KEYS_MIN_ROWS = 100_000;
export const FOREIGN_KEYS_MAX = 1_000;
/** A longer definition is left out: one that is cut would not bring the index back. */
export const DEFINITION_MAX = 4_000;
/** The characters read of a session's query: `track_activity_query_size` can be set far above its 1 kB. */
const QUERY_READ_MAX = 4_096;
/** After this many objects in a row whose lock could not be had, or that ran out of time, the rest keep their estimate. */
const MISSES_MAX = 3;

const TAG = "/* np-db-health */";
const iso = (value: string) => `to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
/** Null stays null: `greatest` alone would make it 0. */
const seconds = (value: string) => `CASE WHEN ${value} IS NOT NULL THEN greatest(0, extract(epoch FROM clock_timestamp() - ${value}))::int END`;

/**
 * Who waits, since when and behind whom. pg_locks is read once, since each read takes the lock table's
 * own locks; pg_blocking_pids, which does too, runs once per session listed and never when nobody waits.
 */
const waits = (versionNum: number) => `${TAG}
  WITH locks AS MATERIALIZED (SELECT pid, locktype, mode, granted, relation, ${versionNum >= 140000 ? "waitstart" : "NULL::timestamptz AS waitstart"} FROM pg_locks),
  waiting AS MATERIALIZED (
    SELECT l.pid, l.locktype, l.mode, l.relation, l.waitstart
    FROM locks l JOIN pg_stat_activity a ON a.pid = l.pid AND a.datname = current_database()
    WHERE NOT l.granted AND l.pid <> pg_backend_pid()
    ORDER BY l.waitstart NULLS LAST, l.pid LIMIT ${WAITING_MAX + 1})
  SELECT w.pid, w.locktype, w.mode, ${seconds("w.waitstart")} AS wait_seconds, pg_blocking_pids(w.pid) AS blocked_by,
         coalesce(w.relation, (SELECT t.relation FROM locks t WHERE t.pid = w.pid AND t.locktype = 'tuple' AND t.granted LIMIT 1))::regclass::text AS relation
  FROM waiting w ORDER BY w.waitstart NULLS LAST, w.pid`;

const SESSIONS = `${TAG}
  SELECT a.pid, coalesce(a.usename, '') AS usename, coalesce(a.usename = current_user, false) AS own, coalesce(a.application_name = 'np-sql-browser', false) AS explorer, a.state,
         ${seconds("a.state_change")} AS state_seconds, to_char(a.state_change AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS state_since, ${seconds("a.xact_start")} AS transaction_seconds,
         CASE WHEN a.usename = current_user THEN left(a.query, ${QUERY_READ_MAX}) END AS query
  FROM pg_stat_activity a WHERE a.datname = current_database() AND a.pid = ANY ($1::int[])`;

const LOCKS = `${TAG}
  SELECT coalesce(l.pid, 0) AS pid, a.usename, l.relation::regclass::text AS relation, l.locktype, l.mode, l.granted
  FROM pg_locks l JOIN pg_class c ON c.oid = l.relation AND c.relkind IN ('r', 'p', 'm') JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_stat_activity a ON a.pid = l.pid
  WHERE l.locktype IN ('relation', 'tuple') AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND n.nspname !~ '^pg_' AND l.pid IS DISTINCT FROM pg_backend_pid()
  ORDER BY l.granted, l.pid LIMIT ${LOCKS_MAX + 1}`;

/**
 * The counters' age is the database's `stats_reset`. From PostgreSQL 15 it stays null until somebody resets them; then the server-wide
 * statistics' is taken, and `counters_own` says so: a database created later has younger counters than that (COUNTERS_SEEN). When a backend dies the server clears every counter, sets that one again and keeps its own start time, so
 * `pg_postmaster_start_time()` can be far older than the counters: it is never used. A clean restart keeps the counters and both times.
 */
const HEADER = `${TAG}
  SELECT split_part(current_setting('server_version'), ' ', 1) AS version, current_setting('server_version_num')::int AS version_num, pg_is_in_recovery() AS replica,
         ${iso("coalesce(d.stats_reset, (SELECT stats_reset FROM pg_stat_bgwriter))")} AS counters_since, d.stats_reset IS NOT NULL AS counters_own,
         (SELECT sum(numbackends) FROM pg_stat_database)::int AS connections, current_setting('max_connections')::int AS max_connections,
         current_setting('autovacuum')::bool AS autovacuum, current_setting('track_counts')::bool AS track_counts,
         current_setting('pg_stat_statements.max', true) IS NOT NULL AS statements_loaded,
         EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS statements_extension,
         (SELECT sum(relpages::bigint) * current_setting('block_size')::bigint FROM pg_class)::float8 AS estimated_bytes
  FROM pg_stat_database d WHERE d.datname = current_database()`;

/**
 * The dates that the database's own counters hold: a reset or a crash clears them with the rest, and a new database starts with none. So
 * the oldest one is a moment when they were already counting. Shared catalogs count for the whole server, and are left out.
 */
const countersSeen = (versionNum: number) => {
  const dates = ["vacuum", "autovacuum", "analyze", "autoanalyze"].map((kind) => `pg_stat_get_last_${kind}_time(c.oid)`);
  return `${TAG}
  SELECT ${iso(`min(least(${[...dates, ...(versionNum >= 160000 ? ["pg_stat_get_lastscan(c.oid)"] : [])].join(", ")}))`)} AS seen
  FROM pg_class c WHERE c.relkind IN ('r', 'm', 't') AND NOT c.relisshared`;
};

/**
 * What makes an index the one it is: its name, kind, columns, order and condition, all in the rows already read. An expression is kept
 * as a tree that also says where in the statement each part was written, which a rebuild may forget: that is left out. pg_get_expr()
 * would be clearer, but it waits for a table that a migration holds.
 */
const INDEX_IDENTITY = `concat_ws(' ', ic.relname, ic.relam, i.indnkeyatts, i.indkey, i.indclass, i.indcollation, i.indoption, ${["indexprs", "indpred"].map((tree) => `regexp_replace(i.${tree}::text, ':location -?[0-9]+', '', 'g')`).join(", ")})`;

/** The counters only add up: the scans from before an index was created stay in them. The newest index and the last scan are what there is to tell them apart. */
const tablesQuery = (versionNum: number) => `${TAG}
  WITH picked AS MATERIALIZED (
    SELECT c.oid, n.nspname, c.relname, c.relkind, c.relispartition, c.relowner, c.reloptions, c.relpages, c.reltuples, c.reltoastrelid, count(*) OVER () AS total
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'm') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_'
    ORDER BY c.relpages DESC, c.oid LIMIT ${TABLES_MAX})
  SELECT p.oid::int8::text AS oid, p.total::float8 AS total, p.nspname, p.relname, p.relkind, p.relispartition, pg_get_userbyid(p.relowner) AS owner,
         pg_has_role(current_user, p.relowner, 'USAGE') AS can_change,
         ((p.relpages::bigint + coalesce(t.relpages, 0)) * current_setting('block_size')::int)::float8 AS table_bytes,
         coalesce(ix.bytes, 0)::float8 AS index_bytes, p.relpages, p.reltuples::float8 AS reltuples,
         pg_stat_get_live_tuples(p.oid)::float8 AS live_rows, pg_stat_get_dead_tuples(p.oid)::float8 AS dead_rows,
         pg_stat_get_numscans(p.oid)::float8 AS seq_scans, pg_stat_get_tuples_returned(p.oid)::float8 AS seq_rows_read, coalesce(ix.scans, 0)::float8 AS index_scans, ix.index_set,
         ${versionNum >= 160000 ? iso("pg_stat_get_lastscan(p.oid)") : "NULL::text"} AS last_seq_scan, newest.relname AS newest_index, newest.indisprimary AS newest_primary, newest.scans AS newest_scans,
         ${iso("greatest(pg_stat_get_last_vacuum_time(p.oid), pg_stat_get_last_autovacuum_time(p.oid))")} AS last_vacuum,
         ${iso("greatest(pg_stat_get_last_analyze_time(p.oid), pg_stat_get_last_autoanalyze_time(p.oid))")} AS last_analyze,
         coalesce((SELECT o.option_value::bool FROM pg_options_to_table(p.reloptions) o WHERE o.option_name = 'autovacuum_enabled'), true) AS autovacuum
  FROM picked p LEFT JOIN pg_class t ON t.oid = p.reltoastrelid
  LEFT JOIN LATERAL (SELECT sum(ic.relpages::bigint) * current_setting('block_size')::int AS bytes, sum(pg_stat_get_numscans(i.indexrelid)) AS scans,
                            hashtextextended(string_agg(${INDEX_IDENTITY}, E'\\n' ORDER BY ic.relname) FILTER (WHERE i.indisvalid AND NOT i.indisprimary), 0)::text AS index_set
                     FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = p.oid) ix ON true
  LEFT JOIN LATERAL (SELECT ic.relname, i.indisprimary, pg_stat_get_numscans(i.indexrelid)::float8 AS scans
                     FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = p.oid AND i.indisvalid ORDER BY i.indexrelid DESC LIMIT 1) newest ON true
  ORDER BY p.relpages DESC, p.oid`;

const FOREIGN_KEYS = `${TAG}
  SELECT c.conrelid::int8::text AS oid, c.confrelid::regclass::text AS references,
         (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS columns
  FROM pg_constraint c
  WHERE c.contype = 'f' AND c.conrelid = ANY ($1::oid[])
    AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indisvalid AND i.indpred IS NULL
                    AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey
                    AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] <@ c.conkey)
  ORDER BY c.conrelid, c.conname LIMIT ${FOREIGN_KEYS_MAX + 1}`;

/** A primary key, a unique or exclusion constraint, a foreign key's target (always a unique index), a replica identity. */
const ENFORCES = "(i.indisprimary OR i.indisunique OR i.indisexclusion OR i.indisreplident)";
/**
 * The invalid ones first, then those that keep no rule, then those that do; each by size. So a list that is cut leaves out one that
 * could be dropped only when it has nothing else. The rows are picked before anything is looked up for them, and `< 1` is `= 0` for a
 * count: PostgreSQL takes an equality for rare, and then looks up every index on its own instead of reading pg_class once.
 */
const INDEXES = `${TAG}
  WITH picked AS MATERIALIZED (
    SELECT i.indexrelid, i.indrelid, i.indkey, i.indisvalid, ${ENFORCES} AS enforces, n.nspname, ic.relname, ic.relpages, ic.relispartition
    FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_namespace n ON n.oid = ic.relnamespace
    WHERE n.nspname !~ '^pg_' AND ic.relkind = 'i' AND (pg_stat_get_numscans(i.indexrelid) < 1 OR NOT i.indisvalid)
    ORDER BY i.indisvalid, i.indisvalid AND ${ENFORCES}, ic.relpages DESC, i.indexrelid LIMIT ${INDEXES_MAX + 1})
  SELECT p.indexrelid::int8::text AS oid, p.nspname, p.relname, tc.relname AS table_name, pg_get_userbyid(tc.relowner) AS owner,
         (p.relpages::bigint * current_setting('block_size')::int)::float8 AS bytes, pg_stat_get_numscans(p.indexrelid)::float8 AS scans, p.indisvalid AS valid, p.enforces,
         p.relispartition AS partition,
         (SELECT k.confrelid::regclass::text FROM pg_constraint k WHERE k.contype = 'f' AND k.conrelid = p.indrelid
            AND (p.indkey::int2[])[0:cardinality(k.conkey) - 1] @> k.conkey LIMIT 1) AS foreign_key_to
  FROM picked p JOIN pg_class tc ON tc.oid = p.indrelid
  ORDER BY p.indisvalid, p.indisvalid AND p.enforces, p.relpages DESC, p.indexrelid`;

const DEFINITION = `${TAG} SELECT left(pg_get_indexdef($1::oid), ${DEFINITION_MAX + 1}) AS definition`;
const SIZES = `${TAG} SELECT pg_table_size($1::oid)::float8 AS table_bytes, pg_indexes_size($1::oid)::float8 AS index_bytes`;
const DATABASE_SIZE = `${TAG} SELECT pg_database_size(current_database())::float8 AS bytes`;

/** The rows of a query, by column name. healthDatabase.ts gives it over the check's connection. */
export type HealthQuery = <Row extends object>(text: string, values?: unknown[]) => Promise<Row[]>;

export interface HealthRun {
  query: HealthQuery;
  scope: HealthScope;
  /** The reason a section failed with this error; undefined when the whole check has to end with it (a lost connection). */
  reasonOf: (error: unknown) => Unavailable | undefined;
  /** Whether another section may still start. The first one always does. */
  hasTime: () => boolean;
  versionNum: number;
  /** How each section went, for the worker's log: its name, and its reason when it was not read. */
  report?: (section: string, outcome: "ok" | Unavailable) => void;
}

export type HealthSections = Pick<HealthAnswer, "locks" | "server" | "tables" | "indexes" | "database_size">;

/** Runs the check's sections, one after another, on an open READ ONLY transaction. */
export async function readHealth({ query, scope, reasonOf, hasTime, versionNum, report = () => {} }: HealthRun): Promise<HealthSections> {
  /** One savepoint around `work`; its error, unless it ends the check, is the section's reason. */
  async function section<T>(name: string, work: () => Promise<{ data: T; truncated?: boolean }>, first = false): Promise<Section<T>> {
    const unavailable = (reason: Unavailable): Section<T> => {
      report(name, reason);
      return { status: "unavailable", reason };
    };
    if (!first && !hasTime()) return unavailable("skipped");
    await query(`${TAG} SAVEPOINT section`);
    try {
      const { data, truncated } = await work();
      report(name, "ok");
      return { status: "ok", data, ...(truncated ? { truncated } : {}) };
    } catch (error) {
      const reason = reasonOf(error);
      if (reason === undefined) throw error;
      return unavailable(reason);
    } finally {
      // Whatever lock the section took on a table goes with it. On a lost connection there is nothing to undo.
      await query(`${TAG} ROLLBACK TO SAVEPOINT section`).catch(() => {});
    }
  }

  /** One statement per object; an object that cannot be read is left as it is, and several in a row end the section. */
  async function each<Row extends object>(oids: string[], text: string, keep: (oid: string, row: Row) => void): Promise<{ data: null }> {
    let misses = 0;
    for (const oid of oids) {
      if (misses === MISSES_MAX || !hasTime()) break;
      try {
        const [row] = await query<Row>(text, [oid]);
        if (row) keep(oid, row);
        misses = 0;
      } catch (error) {
        if (reasonOf(error) === undefined) throw error;
        misses++;
        await query(`${TAG} ROLLBACK TO SAVEPOINT section`);
      }
    }
    return { data: null };
  }

  const locks = await section("locks", () => readLocks(query, versionNum, reasonOf), true);
  if (scope === "locks") return { locks };

  let estimatedBytes: number | undefined;
  const server = await section("server", async () => {
    const [row] = await query<HeaderRow>(HEADER);
    estimatedBytes = row!.estimated_bytes;
    return { data: serverOf(row!) };
  });
  // On its own: if it fails, only this date is missing.
  if (server.status === "ok" && server.data.counters.source === "server") {
    const { counters } = server.data;
    await section("counters_seen", async () => {
      counters.seen = (await query<{ seen: string | null }>(countersSeen(versionNum)))[0]?.seen ?? null;
      return { data: null };
    });
  }

  /** The tables read, by oid, for the sections that complete them. */
  const byOid = new Map<string, HealthTable>();
  const tables = await section("tables", async () => {
    const rows = await query<TableRow>(tablesQuery(versionNum));
    const items = rows.map((row) => {
      const table = tableOf(row, versionNum);
      byOid.set(row.oid, table);
      return table;
    });
    const total = rows[0]?.total ?? 0;
    return { data: { total, items }, truncated: total > items.length };
  });

  const large = [...byOid].filter(([, table]) => Math.max(table.row_estimate ?? 0, table.live_rows) > FOREIGN_KEYS_MIN_ROWS);
  if (large.length) {
    await section("foreign_keys", async () => {
      const rows = await query<{ oid: string; references: string; columns: string[] }>(FOREIGN_KEYS, [large.map(([oid]) => oid)]);
      // Cut, the list could leave a table's own out: none is told.
      if (rows.length > FOREIGN_KEYS_MAX) return { data: null };
      for (const [, table] of large) table.unindexed_foreign_keys = [];
      for (const row of rows) byOid.get(row.oid)!.unindexed_foreign_keys!.push({ columns: row.columns, references: row.references });
      return { data: null };
    });
  }

  const indexOids = new Map<string, HealthIndex>();
  const indexes = await section("indexes", async () => {
    const rows = await query<IndexRow>(INDEXES);
    const items = rows.slice(0, INDEXES_MAX).map(({ oid, nspname, relname, table_name, ...facts }): HealthIndex => {
      const index = { schema: nspname, name: relname, table: table_name, ...facts, definition: null };
      indexOids.set(oid, index);
      return index;
    });
    return { data: { items }, truncated: rows.length > INDEXES_MAX };
  });

  // Only what could be dropped needs a way back, an invalid unique index too; the list has the invalid ones first, then by size.
  const droppable = [...indexOids].filter(([, index]) => !index.partition && (!index.valid || !index.enforces)).slice(0, EXACT_MAX);
  if (droppable.length) {
    await section("index_definitions", () =>
      each<{ definition: string | null }>(droppable.map(([oid]) => oid), DEFINITION, (oid, { definition }) => {
        if (definition !== null && definition.length <= DEFINITION_MAX) indexOids.get(oid)!.definition = definition;
      }),
    );
  }

  const heaviest = [...byOid].sort(([, a], [, b]) => b.table_bytes + b.index_bytes - a.table_bytes - a.index_bytes).slice(0, EXACT_MAX);
  if (heaviest.length) {
    await section("sizes", () =>
      each<{ table_bytes: number | null; index_bytes: number | null }>(heaviest.map(([oid]) => oid), SIZES, (oid, sizes) => {
        // Null: the table was dropped since it was listed.
        if (sizes.table_bytes === null || sizes.index_bytes === null) return;
        Object.assign(byOid.get(oid)!, { table_bytes: sizes.table_bytes, index_bytes: sizes.index_bytes, size_source: "exact" });
      }),
    );
  }

  const exact = await section<{ bytes: number; source: "exact" | "estimate" }>("database_size", async () => ({ data: { bytes: (await query<{ bytes: number }>(DATABASE_SIZE))[0]!.bytes, source: "exact" } }));
  const databaseSize = exact.status === "unavailable" && estimatedBytes !== undefined ? { status: "ok" as const, data: { bytes: estimatedBytes, source: "estimate" as const } } : exact;

  return { locks, server, tables, indexes, database_size: databaseSize };
}

async function readLocks(query: HealthQuery, versionNum: number, reasonOf: HealthRun["reasonOf"]): Promise<{ data: Locks; truncated?: boolean }> {
  const waiting = await query<{ pid: number; locktype: string; mode: string; wait_seconds: number | null; blocked_by: number[]; relation: string | null }>(waits(versionNum));
  const listed = waiting.slice(0, WAITING_MAX);
  const pids = [...new Set(listed.flatMap(({ pid, blocked_by }) => [pid, ...blocked_by]))].filter((pid) => pid !== 0);
  const sessions = pids.length ? await query<SessionRow>(SESSIONS, [pids.slice(0, SESSIONS_MAX)]) : [];
  let all: Array<{ pid: number; usename: string | null; relation: string; locktype: string; mode: string; granted: boolean }> | null;
  try {
    all = await query(LOCKS);
  } catch (error) {
    // Who blocks whom is already known: it is answered without the full list.
    if (reasonOf(error) === undefined) throw error;
    all = null;
  }
  return {
    data: {
      waiting: listed.map(({ pid, locktype, mode, wait_seconds, blocked_by, relation }) => ({ pid, lock: lockKind(locktype), table: relation, mode, wait_seconds, blocked_by: blocked_by.slice(0, BLOCKERS_MAX) })),
      sessions: sessions.map(sessionOf),
      all: all && all.slice(0, LOCKS_MAX).map(({ pid, usename, relation, locktype, mode, granted }) => ({ pid, user: usename, table: relation, mode, tuple: locktype === "tuple", granted })),
    },
    truncated: waiting.length > WAITING_MAX || pids.length > SESSIONS_MAX || (all?.length ?? 0) > LOCKS_MAX || listed.some(({ blocked_by }) => blocked_by.length > BLOCKERS_MAX),
  };
}

/** A row's lock is waited for as the other transaction's end (`transactionid`), or as a turn for the row (`tuple`). */
const lockKind = (locktype: string): WaitingSession["lock"] => (locktype === "relation" ? "table" : locktype === "tuple" || locktype === "transactionid" ? "row" : "other");

interface SessionRow {
  pid: number;
  usename: string;
  own: boolean;
  explorer: boolean;
  state: string | null;
  state_seconds: number | null;
  state_since: string | null;
  transaction_seconds: number | null;
  query: string | null;
}

export function sessionOf({ usename, query, ...facts }: SessionRow): LockSession {
  if (!facts.own) return { pid: facts.pid, user: usename, own: false, explorer: facts.explorer, state: null, state_seconds: null, state_since: null, transaction_seconds: null, query: null, query_hidden: true };
  const masked = query ? maskQuery(query) : null;
  return { ...facts, user: usename, query: masked, query_hidden: Boolean(query) && masked === null };
}

interface HeaderRow {
  version: string;
  version_num: number;
  replica: boolean;
  counters_since: string | null;
  counters_own: boolean;
  connections: number;
  max_connections: number;
  autovacuum: boolean;
  track_counts: boolean;
  statements_loaded: boolean;
  statements_extension: boolean;
  estimated_bytes: number;
}

const serverOf = (row: HeaderRow): ServerFacts => ({
  version: row.version,
  version_num: row.version_num,
  replica: row.replica,
  counters: { since: row.counters_since, source: row.counters_since === null ? null : row.counters_own ? "database" : "server", seen: null },
  connections: { used: row.connections, max: row.max_connections },
  autovacuum: row.autovacuum,
  track_counts: row.track_counts,
  query_stats: { loaded: row.statements_loaded, extension: row.statements_extension },
});

interface TableRow {
  oid: string;
  total: number;
  nspname: string;
  relname: string;
  relkind: string;
  relispartition: boolean;
  owner: string;
  can_change: boolean;
  table_bytes: number;
  index_bytes: number;
  relpages: number;
  reltuples: number;
  live_rows: number;
  dead_rows: number;
  seq_scans: number;
  seq_rows_read: number;
  index_scans: number;
  index_set: string | null;
  last_seq_scan: string | null;
  newest_index: string | null;
  newest_primary: boolean | null;
  newest_scans: number | null;
  last_vacuum: string | null;
  last_analyze: string | null;
  autovacuum: boolean;
}

/** `reltuples` of a table never vacuumed nor analyzed: -1, and before PostgreSQL 14 a 0 an empty table has too. */
const neverCounted = (row: TableRow, versionNum: number) => (versionNum >= 140000 ? row.reltuples < 0 : row.reltuples === 0 && row.relpages === 0);

const tableOf = (row: TableRow, versionNum: number): HealthTable => ({
  schema: row.nspname,
  name: row.relname,
  kind: row.relkind === "m" ? "materialized_view" : "table",
  partition: row.relispartition,
  owner: row.owner,
  can_change: row.can_change,
  table_bytes: row.table_bytes,
  index_bytes: row.index_bytes,
  size_source: "estimate",
  row_estimate: neverCounted(row, versionNum) ? null : Math.round(row.reltuples),
  live_rows: row.live_rows,
  dead_rows: row.dead_rows,
  seq_scans: row.seq_scans,
  seq_rows_read: row.seq_rows_read,
  index_scans: row.index_scans,
  last_seq_scan: row.last_seq_scan,
  newest_index: row.newest_index === null ? null : { name: row.newest_index, primary: row.newest_primary!, scans: row.newest_scans! },
  index_set: row.index_set,
  last_vacuum: row.last_vacuum,
  last_analyze: row.last_analyze,
  autovacuum: row.autovacuum,
  unindexed_foreign_keys: null,
});

interface IndexRow extends Omit<HealthIndex, "schema" | "name" | "table" | "definition"> {
  oid: string;
  nspname: string;
  relname: string;
  table_name: string;
}

/** The answer cut to what one sealed result holds: tables go first, from the smallest, and `truncated` says so. */
export function fitHealth(answer: HealthAnswer, maxBytes: number): HealthAnswer {
  const fits = (candidate: HealthAnswer) => Buffer.byteLength(JSON.stringify({ ok: true, data: candidate }), "utf8") <= maxBytes;
  if (fits(answer) || answer.tables?.status !== "ok") return answer;
  const { data } = answer.tables;
  const items = [...data.items].sort((a, b) => b.table_bytes + b.index_bytes - a.table_bytes - a.index_bytes);
  const first = (count: number): HealthAnswer => ({ ...answer, tables: { status: "ok", data: { total: data.total, items: items.slice(0, count) }, truncated: true } });
  let low = 0;
  let high = items.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(first(middle))) low = middle;
    else high = middle - 1;
  }
  return first(low);
}
