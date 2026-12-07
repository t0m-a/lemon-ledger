import type {
  EpisodicEventType,
  EpisodicLogRow,
  EventLogQueryMode,
  QueryEventLogParams,
  QueryEventLogResult
} from "../types";
import { buildSafeFts5Query } from "./retrieval";
import type { CoreContext } from "./storage";

const VALID_MODES = new Set<EventLogQueryMode>(["describe", "search", "window", "sql"]);
const VALID_EVENT_TYPES = new Set<EpisodicEventType>([
  "tool_call",
  "observation",
  "checkpoint",
  "architecture_review",
  "bug_resolution",
  "error_resolution"
]);

const MAX_SOURCE_EVENT_IDS = 1000;
const MAX_SQL_LENGTH = 4000;
const MAX_SQL_JOINS = 1;
const MAX_SQL_RESULT_BYTES = 131_072;
const MAX_SQL_CELL_CHARS = 16_384;
const UTF8_ENCODER = new TextEncoder();
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DEFAULT_WINDOW_RADIUS = 5;
const MAX_WINDOW_RADIUS = 50;

const FORBIDDEN_SQL_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|TRIGGER|RECURSIVE|EXPLAIN)\b/i;

const FORBIDDEN_SQL_FUNCTIONS =
  /\b(randomblob|zeroblob|load_extension|sqlite_compileoption_get|sqlite_compileoption_used)\s*\(/i;

const ALLOWED_EVENT_LOG_TABLES = new Set([
  "episodic_logs",
  "episodic_logs_fts",
  "json_each",
  "json_tree"
]);

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function mapEpisodicRow(row: Record<string, SqlStorageValue>): EpisodicLogRow {
  return {
    log_id: Number(row.log_id),
    session_id: String(row.session_id ?? ""),
    client_id: String(row.client_id ?? ""),
    event_type: String(row.event_type ?? "observation") as EpisodicEventType,
    payload: String(row.payload ?? ""),
    consolidated: Number(row.consolidated ?? 0),
    created_at: Number(row.created_at ?? 0)
  };
}

/**
 * Normalizes an array of L2 episodic log IDs into sorted, deduplicated positive integers.
 */
export function normalizeSourceEventIds(ids?: readonly unknown[] | null): number[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    return [];
  }
  const unique = new Set<number>();
  for (const raw of ids) {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (Number.isInteger(n) && n > 0) {
      unique.add(n);
      if (unique.size >= MAX_SOURCE_EVENT_IDS) {
        break;
      }
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

export function serializeSourceEventIds(ids?: readonly unknown[] | null): string {
  return JSON.stringify(normalizeSourceEventIds(ids));
}

export function parseSourceEventIdsJson(raw?: string | null): number[] {
  if (!raw || typeof raw !== "string") {
    return [];
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[]") {
    return [];
  }
  try {
    const parsed = JSON.parse(trimmed);
    return normalizeSourceEventIds(parsed);
  } catch {
    return [];
  }
}

/**
 * Strips single-quoted string literals so keyword checks do not reject harmless text literals.
 */
function stripSingleQuotedLiterals(sql: string): string {
  return sql.replace(/'(?:''|[^'])*'/g, "''");
}

/**
 * Rejects comma-separated table lists inside any FROM clause (e.g. `FROM a, b`)
 * at the same parenthesis depth as the FROM keyword.
 */
function hasCommaJoinInFromClause(sqlWithoutLiterals: string): boolean {
  const fromRegex = /\bFROM\b/gi;
  let match: RegExpExecArray | null;
  const stopKeyword =
    /^(?:WHERE|GROUP|HAVING|ORDER|LIMIT|UNION|INTERSECT|EXCEPT|WINDOW|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|ON|USING|SET|VALUES)\b/i;

  while ((match = fromRegex.exec(sqlWithoutLiterals)) !== null) {
    let depth = 0;
    let i = match.index + match[0].length;
    while (i < sqlWithoutLiterals.length) {
      const ch = sqlWithoutLiterals[i];
      if (ch === "(") {
        depth++;
        i++;
        continue;
      }
      if (ch === ")") {
        if (depth === 0) break;
        depth--;
        i++;
        continue;
      }
      if (depth === 0) {
        if (ch === ",") {
          return true;
        }
        if (/[a-z_]/i.test(ch) && (i === 0 || !/[a-z0-9_]/i.test(sqlWithoutLiterals[i - 1]))) {
          if (stopKeyword.test(sqlWithoutLiterals.slice(i))) {
            break;
          }
        }
      }
      i++;
    }
  }
  return false;
}

/**
 * Collects table aliases bound to allowed L2 tables (e.g. `FROM episodic_logs e`
 * or `FROM episodic_logs_fts AS f`) because SQLite's EXPLAIN QUERY PLAN prints the alias
 * in `SCAN <alias> ...` / `SEARCH <alias> ...`.
 */
function collectAllowedTableAliases(sqlWithoutLiterals: string): Set<string> {
  const aliases = new Set<string>();
  const aliasRegex =
    /\b(?:FROM|JOIN)\s+(?:episodic_logs|episodic_logs_fts|json_each|json_tree)\s+(?:AS\s+)?([a-z_][a-z0-9_]*)\b/gi;
  const reserved = new Set([
    "where",
    "join",
    "inner",
    "left",
    "right",
    "full",
    "cross",
    "natural",
    "on",
    "using",
    "group",
    "having",
    "order",
    "limit",
    "union",
    "intersect",
    "except"
  ]);
  let m: RegExpExecArray | null;
  while ((m = aliasRegex.exec(sqlWithoutLiterals)) !== null) {
    const alias = m[1].toLowerCase();
    if (!reserved.has(alias)) {
      aliases.add(alias);
    }
  }
  return aliases;
}

/**
 * Verifies SQLite's EXPLAIN QUERY PLAN output references only allowed L2 tables.
 */
function assertExplainPlanAllowedTables(
  sql: SqlStorage,
  wrappedSql: string,
  allowedTables: ReadonlySet<string>,
  allowedAliases: ReadonlySet<string>
): void {
  const planRows = sql
    .exec<Record<string, SqlStorageValue>>(`EXPLAIN QUERY PLAN ${wrappedSql}`)
    .toArray();
  const internalPlanKeywords = new Set([
    "subquery",
    "co-routine",
    "cte",
    "constant",
    "materialize",
    "table",
    "virtual"
  ]);
  for (const row of planRows) {
    const detail = String(row.detail ?? "");
    const scanMatch = detail.match(
      /\b(?:SCAN|SEARCH)\s+(?:TABLE\s+)?([a-z_][a-z0-9_]*|"[^"]+"|`[^`]+`|\[[^\]]+\])/i
    );
    if (!scanMatch) continue;
    const rawName = scanMatch[1].replace(/["`[\]]/g, "").toLowerCase();
    if (internalPlanKeywords.has(rawName)) continue;
    if (allowedTables.has(rawName) || allowedAliases.has(rawName)) continue;
    throw new Error(
      `Table '${rawName}' is not permitted in query_event_log SQL mode (allowed: episodic_logs, episodic_logs_fts).`
    );
  }
}

/**
 * Validates that a user-supplied SQL query is a single read-only SELECT/WITH statement.
 */
export function validateReadOnlySql(rawSql: string): string {
  const trimmed = (rawSql ?? "").trim();
  if (!trimmed) {
    throw new Error("query_event_log mode 'sql' requires a non-empty sql query.");
  }
  if (trimmed.length > MAX_SQL_LENGTH) {
    throw new Error(`SQL query exceeds maximum length of ${MAX_SQL_LENGTH} characters.`);
  }

  // Allow at most one trailing semicolon; reject multi-statement queries.
  const withoutTrailingSemi = trimmed.replace(/;\s*$/, "").trim();
  const withoutLiterals = stripSingleQuotedLiterals(withoutTrailingSemi);

  if (withoutLiterals.includes(";")) {
    throw new Error("Multiple SQL statements are not allowed in read-only event log queries.");
  }
  if (/--|\/\*/.test(withoutLiterals)) {
    throw new Error("SQL comments are not allowed in read-only event log queries.");
  }
  if (!/^(SELECT|WITH)\b/i.test(withoutLiterals)) {
    throw new Error("Only read-only SELECT or WITH queries are allowed in query_event_log.");
  }
  if (FORBIDDEN_SQL_KEYWORDS.test(withoutLiterals)) {
    throw new Error(
      "Write, DDL, PRAGMA, transaction, or RECURSIVE keywords are forbidden in read-only SQL."
    );
  }
  if (FORBIDDEN_SQL_FUNCTIONS.test(withoutLiterals)) {
    throw new Error("Resource-intensive or unsafe SQLite functions are forbidden in read-only SQL.");
  }

  // Cap JOIN count and forbid comma-separated FROM joins to prevent cross-join DoS and table bypasses
  const joinMatches = withoutLiterals.match(/\bJOIN\b/gi);
  if (joinMatches && joinMatches.length > MAX_SQL_JOINS) {
    throw new Error(
      `At most ${MAX_SQL_JOINS} JOIN is permitted in query_event_log SQL mode.`
    );
  }
  if (hasCommaJoinInFromClause(withoutLiterals)) {
    throw new Error(
      "Comma-separated FROM joins are not permitted in query_event_log SQL mode; use an explicit JOIN."
    );
  }

  // Reject quoted, bracketed, backticked, or single-quoted table identifiers after FROM/JOIN
  if (/\b(?:FROM|JOIN)\s+(?:["`[\]]|'')/i.test(withoutLiterals)) {
    throw new Error(
      "Quoted or bracketed table identifiers are not permitted in query_event_log SQL mode."
    );
  }

  // Collect CTE names declared in WITH clauses so they are allowed in FROM/JOIN references
  const cteNames = new Set<string>();
  const cteRegex = /\b(?:WITH|,)\s+([a-z_][a-z0-9_]*)\s+AS\s*\(/gi;
  let cteMatch: RegExpExecArray | null;
  while ((cteMatch = cteRegex.exec(withoutLiterals)) !== null) {
    cteNames.add(cteMatch[1].toLowerCase());
  }

  // Enforce L2 event-log table allowlist on FROM/JOIN targets (subqueries starting with '(' are checked recursively)
  const tableRefRegex = /\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_."`[\]]*)/gi;
  let tableMatch: RegExpExecArray | null;
  while ((tableMatch = tableRefRegex.exec(withoutLiterals)) !== null) {
    const rawTable = tableMatch[1].replace(/["`[\]]/g, "").toLowerCase();
    const baseName = rawTable.includes(".") ? rawTable.split(".").pop()! : rawTable;
    if (!ALLOWED_EVENT_LOG_TABLES.has(baseName) && !cteNames.has(baseName)) {
      throw new Error(
        `Table '${baseName}' is not permitted in query_event_log SQL mode (allowed: episodic_logs, episodic_logs_fts).`
      );
    }
  }

  return withoutTrailingSemi;
}

function queryScalar(sql: SqlStorage, query: string): number {
  const row = sql.exec<Record<string, SqlStorageValue>>(query).one();
  return Number(row.c ?? 0);
}

/**
 * Read-only L2 Immutable Event Store drill-down:
 *  - describe: table counts, consolidation breakdown, and FTS5 sync health
 *  - search:   FTS5 BM25 search over episodic_logs_fts with optional filters
 *  - window:   contiguous +/- radius window around a target episodic log_id
 *  - sql:      guarded read-only SELECT/WITH executed under PRAGMA query_only = ON
 */
export async function queryEventLog(
  ctx: CoreContext,
  params: QueryEventLogParams
): Promise<QueryEventLogResult> {
  const mode = params.mode;
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Unsupported query_event_log mode: ${String(mode)}`);
  }

  if (mode === "describe") {
    const totalEvents = queryScalar(ctx.sql, "SELECT COUNT(*) AS c FROM episodic_logs");
    const pendingEvents = queryScalar(
      ctx.sql,
      "SELECT COUNT(*) AS c FROM episodic_logs WHERE consolidated = 0"
    );
    const consolidatedEvents = queryScalar(
      ctx.sql,
      "SELECT COUNT(*) AS c FROM episodic_logs WHERE consolidated = 1"
    );
    const quarantinedEvents = queryScalar(
      ctx.sql,
      "SELECT COUNT(*) AS c FROM episodic_logs WHERE consolidated = 2"
    );
    const ftsSyncedEvents = queryScalar(ctx.sql, "SELECT COUNT(*) AS c FROM episodic_logs_fts");

    return {
      mode: "describe",
      totalEvents,
      pendingEvents,
      consolidatedEvents,
      quarantinedEvents,
      ftsSyncedEvents,
      columns: [
        "log_id",
        "session_id",
        "client_id",
        "event_type",
        "payload",
        "consolidated",
        "created_at"
      ],
      rowCount: 0
    };
  }

  if (mode === "window") {
    const logId = params.logId;
    if (typeof logId !== "number" || !Number.isInteger(logId) || logId <= 0) {
      throw new Error("query_event_log mode 'window' requires a positive integer logId.");
    }
    const radius = clampInt(params.windowRadius, 0, MAX_WINDOW_RADIUS, DEFAULT_WINDOW_RADIUS);
    const minId = Math.max(1, logId - radius);
    const maxId = logId + radius;
    const sessionFilter = params.sessionId?.trim() || null;

    const rows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT log_id, session_id, client_id, event_type, payload, consolidated, created_at
         FROM episodic_logs
         WHERE log_id BETWEEN ? AND ?
           AND (? IS NULL OR session_id = ?)
         ORDER BY log_id ASC`,
        minId,
        maxId,
        sessionFilter,
        sessionFilter
      )
      .toArray();

    const events = rows.map(mapEpisodicRow);
    return {
      mode: "window",
      events,
      rowCount: events.length,
      truncated: false
    };
  }

  const limit = clampInt(params.limit, 1, MAX_LIMIT, DEFAULT_LIMIT);

  if (mode === "search") {
    const sessionFilter = params.sessionId?.trim() || null;
    const clientFilter = params.clientId?.trim() || null;
    const eventTypeFilter =
      params.eventType && VALID_EVENT_TYPES.has(params.eventType) ? params.eventType : null;
    const ftsQuery = buildSafeFts5Query(params.query ?? "");

    let rows: Array<Record<string, SqlStorageValue>>;
    if (ftsQuery) {
      rows = ctx.sql
        .exec<Record<string, SqlStorageValue>>(
          `SELECT e.log_id, e.session_id, e.client_id, e.event_type, e.payload, e.consolidated, e.created_at
           FROM episodic_logs_fts f
           JOIN episodic_logs e ON e.log_id = f.rowid
           WHERE episodic_logs_fts MATCH ?
             AND (? IS NULL OR e.session_id = ?)
             AND (? IS NULL OR e.client_id = ?)
             AND (? IS NULL OR e.event_type = ?)
           ORDER BY bm25(episodic_logs_fts) ASC, e.log_id DESC
           LIMIT ?`,
          ftsQuery,
          sessionFilter,
          sessionFilter,
          clientFilter,
          clientFilter,
          eventTypeFilter,
          eventTypeFilter,
          limit + 1
        )
        .toArray();
    } else {
      rows = ctx.sql
        .exec<Record<string, SqlStorageValue>>(
          `SELECT log_id, session_id, client_id, event_type, payload, consolidated, created_at
           FROM episodic_logs
           WHERE (? IS NULL OR session_id = ?)
             AND (? IS NULL OR client_id = ?)
             AND (? IS NULL OR event_type = ?)
           ORDER BY created_at DESC, log_id DESC
           LIMIT ?`,
          sessionFilter,
          sessionFilter,
          clientFilter,
          clientFilter,
          eventTypeFilter,
          eventTypeFilter,
          limit + 1
        )
        .toArray();
    }

    const truncated = rows.length > limit;
    const events = rows.slice(0, limit).map(mapEpisodicRow);
    return {
      mode: "search",
      events,
      rowCount: events.length,
      truncated
    };
  }

  // mode === "sql"
  const cleanSql = validateReadOnlySql(params.sql ?? "");
  const allowedAliases = collectAllowedTableAliases(stripSingleQuotedLiterals(cleanSql));
  const wrappedSql = `SELECT * FROM (${cleanSql}) LIMIT ${limit + 1}`;

  let rawRows: Array<Record<string, SqlStorageValue>> = [];
  ctx.sql.exec("PRAGMA query_only = ON");
  try {
    assertExplainPlanAllowedTables(ctx.sql, wrappedSql, ALLOWED_EVENT_LOG_TABLES, allowedAliases);
    rawRows = ctx.sql.exec<Record<string, SqlStorageValue>>(wrappedSql).toArray();
  } finally {
    ctx.sql.exec("PRAGMA query_only = OFF");
  }

  let truncated = rawRows.length > limit;
  const sliced = rawRows.slice(0, limit);
  const columns = sliced.length > 0 ? Object.keys(sliced[0]) : [];
  const rows: Array<Record<string, unknown>> = [];
  let accumulatedBytes = 0;

  for (const row of sliced) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      if (v instanceof Uint8Array) {
        out[k] = `<blob:${v.byteLength}B>`;
      } else if (typeof v === "string" && v.length > MAX_SQL_CELL_CHARS) {
        out[k] = `${v.slice(0, MAX_SQL_CELL_CHARS)}...[truncated]`;
        truncated = true;
      } else {
        out[k] = v;
      }
    }
    const rowBytes = UTF8_ENCODER.encode(JSON.stringify(out)).byteLength;
    if (accumulatedBytes + rowBytes > MAX_SQL_RESULT_BYTES) {
      if (rows.length === 0) {
        throw new Error(
          `SQL result row exceeds maximum allowed response size of ${MAX_SQL_RESULT_BYTES} bytes; select fewer columns or use SUBSTR().`
        );
      }
      truncated = true;
      break;
    }
    accumulatedBytes += rowBytes;
    rows.push(out);
  }

  return {
    mode: "sql",
    columns,
    rows,
    rowCount: rows.length,
    truncated
  };
}

export async function readLogWindow(
  ctx: CoreContext,
  logId: number,
  windowRadius = DEFAULT_WINDOW_RADIUS,
  sessionId?: string
): Promise<QueryEventLogResult> {
  return queryEventLog(ctx, {
    mode: "window",
    logId,
    windowRadius,
    sessionId
  });
}
