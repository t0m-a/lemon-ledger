/**
 * Durable Object read/governance operations backing the v0.2 Cognitive Dashboard.
 * Kept strictly modular in src/core/dashboard-ops.ts and clean-room (single-tenant,
 * declarative namespaces, strictly open-core scope).
 */

import { isProtectedEntity, resolveClientId } from "../config";
import { loadFederationConfig } from "../modules/federation";
import type {
  ActiveDecisionRow,
  AsyncJobRow,
  AsyncJobStatus,
  AsyncJobType,
  ConsolidationRunRow,
  DashboardClientSurface,
  DashboardGraphNode,
  DashboardMemoryListItem,
  DashboardSnapshotResult,
  DashboardStorageEngine,
  EpisodicEventType,
  EpisodicLogRow,
  GetMemoryDetailResult,
  GraphNeighborhoodRow,
  LedgerHealthResult,
  MemoryConflictRow,
  MemoryRecord,
  MemoryType,
  MemoryValidationRow,
  MutationAuditRow,
  MutationOperation,
  NamespaceTypeMatrixRow,
  OutcomeRow,
  OutcomeStatus,
  PurgeEpisodicLogsParams,
  PurgeEpisodicLogsResult,
  ReassignNamespaceParams,
  ReassignNamespaceResult,
  ReassignNamespaceSample,
  SearchMemoriesPaginatedParams,
  SearchMemoriesPaginatedResult,
  ValidationVerdict
} from "../types";
import { parseSourceEventIdsJson } from "./event-log";
import { getConflicts, logMutation } from "./governance";
import {
  getMemoryById,
  runSyncTransaction,
  upsertMemoryEmbedding,
  type CoreContext
} from "./storage";

function nowEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function asNullableString(val: SqlStorageValue | undefined): string | null {
  return val !== null && val !== undefined ? String(val) : null;
}

function asNullableNumber(val: SqlStorageValue | undefined): number | null {
  return val !== null && val !== undefined ? Number(val) : null;
}

function mapMemoryRecord(row: Record<string, SqlStorageValue>): MemoryRecord {
  return {
    id: String(row.id),
    namespace: String(row.namespace),
    memory_type: String(row.memory_type) as MemoryType,
    title: String(row.title),
    content: String(row.content),
    summary: asNullableString(row.summary),
    source_uri: asNullableString(row.source_uri),
    token_count: Number(row.token_count ?? 0),
    importance: Number(row.importance ?? 0.5),
    confidence: Number(row.confidence ?? 1.0),
    access_count: Number(row.access_count ?? 0),
    validated_count: Number(row.validated_count ?? 0),
    invalidated_count: Number(row.invalidated_count ?? 0),
    last_validated_at: asNullableNumber(row.last_validated_at),
    superseded_by: asNullableString(row.superseded_by),
    metadata_json: String(row.metadata_json ?? "{}"),
    source_event_ids_json: String(row.source_event_ids_json ?? "[]"),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    last_accessed_at: Number(row.last_accessed_at ?? 0)
  };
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

function mapDecisionRow(row: Record<string, SqlStorageValue>): ActiveDecisionRow {
  return {
    decision_id: String(row.decision_id),
    namespace: String(row.namespace ?? "global"),
    title: String(row.title ?? ""),
    decision: String(row.decision ?? ""),
    rationale: String(row.rationale ?? ""),
    status: String(row.status ?? "active") as ActiveDecisionRow["status"],
    superseded_by: asNullableString(row.superseded_by),
    source_event_ids_json: String(row.source_event_ids_json ?? "[]"),
    created_at: Number(row.created_at ?? 0)
  };
}

function mapMutationRow(row: Record<string, SqlStorageValue>): MutationAuditRow {
  return {
    mutation_id: Number(row.mutation_id),
    memory_id: String(row.memory_id),
    namespace: String(row.namespace ?? "global"),
    memory_type: String(row.memory_type ?? "semantic"),
    operation: String(row.operation ?? "UPDATE") as MutationOperation,
    client_id: String(row.client_id ?? "unknown"),
    old_title: asNullableString(row.old_title),
    old_content: asNullableString(row.old_content),
    old_summary: asNullableString(row.old_summary),
    old_importance: asNullableNumber(row.old_importance),
    old_source_event_ids_json: asNullableString(row.old_source_event_ids_json),
    old_namespace: asNullableString(row.old_namespace),
    old_memory_type: asNullableString(row.old_memory_type),
    old_metadata_json: asNullableString(row.old_metadata_json),
    old_source_uri: asNullableString(row.old_source_uri),
    new_title: asNullableString(row.new_title),
    new_content: asNullableString(row.new_content),
    new_summary: asNullableString(row.new_summary),
    new_importance: asNullableNumber(row.new_importance),
    new_source_event_ids_json: asNullableString(row.new_source_event_ids_json),
    source_uri: asNullableString(row.source_uri),
    rolled_back: Number(row.rolled_back ?? 0),
    created_at: Number(row.created_at ?? 0)
  };
}

function mapOutcomeRow(row: Record<string, SqlStorageValue>): OutcomeRow {
  return {
    outcome_id: String(row.outcome_id),
    session_id: String(row.session_id ?? ""),
    namespace: String(row.namespace ?? "global"),
    task_type: String(row.task_type ?? ""),
    query: String(row.query ?? ""),
    status: String(row.status ?? "success") as OutcomeStatus,
    result_summary: String(row.result_summary ?? ""),
    failed_attempts: asNullableString(row.failed_attempts),
    cited_memory_ids_json: String(row.cited_memory_ids_json ?? "[]"),
    verifier: asNullableString(row.verifier),
    evidence_uri: asNullableString(row.evidence_uri),
    operator_feedback: asNullableNumber(row.operator_feedback),
    client_id: String(row.client_id ?? "unknown"),
    created_at: Number(row.created_at ?? 0)
  };
}

function mapValidationRow(row: Record<string, SqlStorageValue>): MemoryValidationRow {
  return {
    validation_id: Number(row.validation_id),
    memory_id: String(row.memory_id),
    verdict: String(row.verdict ?? "confirmed") as ValidationVerdict,
    previous_confidence: asNullableNumber(row.previous_confidence),
    new_confidence: asNullableNumber(row.new_confidence),
    evidence_uri: asNullableString(row.evidence_uri),
    notes: asNullableString(row.notes),
    client_id: String(row.client_id ?? "unknown"),
    observed_at: Number(row.observed_at ?? 0),
    created_at: Number(row.created_at ?? 0)
  };
}

function mapAsyncJobRow(row: Record<string, SqlStorageValue>): AsyncJobRow {
  return {
    job_id: String(row.job_id),
    job_type: String(row.job_type) as AsyncJobType,
    status: String(row.status) as AsyncJobStatus,
    payload_json: asNullableString(row.payload_json),
    result_json: asNullableString(row.result_json),
    error: asNullableString(row.error),
    attempts: Number(row.attempts ?? 0),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0)
  };
}

function queryScalar(sql: SqlStorage, query: string, ...bindings: unknown[]): number {
  const row = sql.exec<Record<string, SqlStorageValue>>(query, ...bindings).one();
  return Number(row.c ?? 0);
}

/**
 * Builds the full Cognitive Dashboard snapshot from live Durable Object SQLite tables.
 */
export function getDashboardSnapshot(
  ctx: CoreContext,
  health: LedgerHealthResult
): DashboardSnapshotResult {
  const { sql, config } = ctx;

  // 1. Dynamic Connected Client Surfaces (sorted by most recent activity DESC)
  const surfaceRows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT client_id,
              SUM(mut_c) AS mutations_count,
              SUM(ep_c) AS episodic_count,
              SUM(out_c) AS outcomes_count,
              SUM(val_c) AS validations_count,
              SUM(mut_c + ep_c + out_c + val_c) AS total_events,
              MAX(last_ts) AS last_seen_at
       FROM (
         SELECT client_id, COUNT(*) AS mut_c, 0 AS ep_c, 0 AS out_c, 0 AS val_c, MAX(created_at) AS last_ts
         FROM memory_mutations WHERE client_id IS NOT NULL AND TRIM(client_id) != '' GROUP BY client_id
         UNION ALL
         SELECT client_id, 0, COUNT(*), 0, 0, MAX(created_at)
         FROM episodic_logs WHERE client_id IS NOT NULL AND TRIM(client_id) != '' GROUP BY client_id
         UNION ALL
         SELECT client_id, 0, 0, COUNT(*), 0, MAX(created_at)
         FROM outcomes WHERE client_id IS NOT NULL AND TRIM(client_id) != '' GROUP BY client_id
         UNION ALL
         SELECT client_id, 0, 0, 0, COUNT(*), MAX(created_at)
         FROM memory_validations WHERE client_id IS NOT NULL AND TRIM(client_id) != '' GROUP BY client_id
       )
       GROUP BY client_id
       ORDER BY last_seen_at DESC, total_events DESC, client_id ASC`
    )
    .toArray();

  const clientSurfaces: DashboardClientSurface[] = surfaceRows.map((row) => {
    const mutationsCount = Number(row.mutations_count ?? 0);
    const episodicCount = Number(row.episodic_count ?? 0);
    const outcomesCount = Number(row.outcomes_count ?? 0);
    const validationsCount = Number(row.validations_count ?? 0);
    return {
      clientId: String(row.client_id),
      totalEvents: mutationsCount + episodicCount + outcomesCount + validationsCount,
      mutationsCount,
      episodicCount,
      outcomesCount,
      validationsCount,
      lastSeenAt: Number(row.last_seen_at ?? 0)
    };
  });

  // 2. L2 Event Store statistics
  const l2Total = queryScalar(sql, "SELECT COUNT(*) AS c FROM episodic_logs");
  const l2Pending = queryScalar(sql, "SELECT COUNT(*) AS c FROM episodic_logs WHERE consolidated = 0");
  const l2Consolidated = queryScalar(
    sql,
    "SELECT COUNT(*) AS c FROM episodic_logs WHERE consolidated = 1"
  );
  const l2Quarantined = queryScalar(
    sql,
    "SELECT COUNT(*) AS c FROM episodic_logs WHERE consolidated = 2"
  );
  const l2FtsSynced = queryScalar(sql, "SELECT COUNT(*) AS c FROM episodic_logs_fts");

  // 3. Storage Engines & Indexes (sorted so Top-3 fold shows most active first)
  const lastMemTs = queryScalar(sql, "SELECT COALESCE(MAX(updated_at), 0) AS c FROM memories");
  const lastEpTs = queryScalar(sql, "SELECT COALESCE(MAX(created_at), 0) AS c FROM episodic_logs");
  const lastEdgeTs = queryScalar(sql, "SELECT COALESCE(MAX(valid_from), 0) AS c FROM edges");
  const lastJobTs = queryScalar(sql, "SELECT COALESCE(MAX(updated_at), 0) AS c FROM async_jobs");
  const ftsMemCount = queryScalar(sql, "SELECT COUNT(*) AS c FROM memories_fts");

  const storageEngines: DashboardStorageEngine[] = [
    {
      id: "do-sqlite-l1",
      name: "Durable Object SQLite (L0/L1)",
      engine: "LemonLedgerDO SQLite",
      status: "active",
      count: health.counts.activeMemories,
      detail: `${health.counts.activeMemories} active · ${health.counts.supersededMemories} retired · ${health.counts.activeDecisions} ADRs`,
      lastActivityAt: lastMemTs
    },
    {
      id: "do-fts5",
      name: "FTS5 Lexical Index (BM25)",
      engine: "SQLite FTS5",
      status: "active",
      count: ftsMemCount + l2FtsSynced,
      detail: `${ftsMemCount} memories_fts · ${l2FtsSynced} episodic_logs_fts`,
      lastActivityAt: Math.max(lastMemTs, lastEpTs)
    },
    {
      id: "vectorize-bge-m3",
      name: "Cloudflare Vectorize (1024-dim)",
      engine: ctx.env.EMBEDDING_MODEL || "@cf/baai/bge-m3",
      status: "active",
      count: health.counts.activeMemories,
      detail: `Cosine semantic index + ${ctx.env.RERANKER_MODEL || "@cf/baai/bge-reranker-base"}`,
      lastActivityAt: lastMemTs
    },
    {
      id: "temporal-kg",
      name: "Temporal Knowledge Graph",
      engine: "1–2 Hop PageRank Subgraph",
      status: health.counts.activeEdges > 0 || health.counts.entities > 0 ? "active" : "idle",
      count: health.counts.activeEdges,
      detail: `${health.counts.entities} entities · ${health.counts.activeEdges} active edges`,
      lastActivityAt: lastEdgeTs
    },
    {
      id: "tier2-event-store",
      name: "Tier-2 Immutable Event Store (L2)",
      engine: "episodic_logs + memory_mutations",
      status: l2Total > 0 || health.counts.mutations > 0 ? "active" : "idle",
      count: l2Total + health.counts.mutations,
      detail: `${l2Total} episodic (${l2Pending} pending) · ${health.counts.mutations} audit diffs`,
      lastActivityAt: lastEpTs
    },
    {
      id: "llm-provider",
      name: "Consolidation & Triage Inference",
      engine: health.llmProvider,
      status: "active",
      count: health.lastConsolidation ? health.lastConsolidation.run_id : 0,
      detail: `Provider: ${health.llmProvider} · Consolidation @ ${String(config.consolidation.hourUtc).padStart(2, "0")}:00 UTC`,
      lastActivityAt: health.lastConsolidation?.created_at ?? 0
    },
    {
      id: "optional-queue",
      name: "Async Maintenance Queue",
      engine: health.queueEnabled ? "Cloudflare Queues (LEDGER_QUEUE)" : "Synchronous Fallback",
      status: health.queueEnabled ? "active" : "optional_unbound",
      count: health.counts.asyncJobs,
      detail: health.queueEnabled
        ? `${health.counts.asyncJobs} jobs tracked via LEDGER_QUEUE`
        : `Unbound (opt-in) · ${health.counts.asyncJobs} jobs via sync fallback`,
      lastActivityAt: lastJobTs
    },
    {
      id: "optional-oauth-kv",
      name: "OAuth 2.1 / OIDC & KV Cache",
      engine: health.kvCacheEnabled
        ? "Cloudflare KV (LEDGER_CACHE)"
        : health.oauthEnabled
          ? "Stateless OAuth 2.1 + PKCE"
          : "Static Bearer PSK Only",
      status: health.oauthEnabled || health.kvCacheEnabled ? "active" : "optional_unbound",
      count: Number(health.oauthEnabled) + Number(health.kvCacheEnabled),
      detail: health.oauthEnabled
        ? health.kvCacheEnabled
          ? "OAuth 2.1/OIDC active · KV jti revocation & rate-limiting enabled"
          : "OAuth 2.1/OIDC active · LEDGER_CACHE KV optional (stateless mode)"
        : health.kvCacheEnabled
          ? "LEDGER_CACHE KV bound · OAuth disabled (PSK + rate-limiting)"
          : "Unbound (opt-in) · Static MCP_BEARER_TOKEN authentication",
      lastActivityAt: 0
    },
    (() => {
      const fed = loadFederationConfig(ctx.env);
      const boundCount = Number(fed.archiveDbEnabled) + Number(fed.archiveVectorEnabled);
      return {
        id: "optional-federation",
        name: "Tier-2 Archive & LAN Federation",
        engine: fed.archiveDbEnabled && fed.archiveVectorEnabled
          ? "D1 FTS5 + Archive Vectorize"
          : fed.archiveDbEnabled
            ? "Cloudflare D1 (ARCHIVE_DB)"
            : fed.archiveVectorEnabled
              ? "Vectorize (ARCHIVE_VECTOR_INDEX)"
              : fed.enabled
                ? "Cloud-to-LAN Sync Push Only"
                : "Unbound (Opt-In)",
        status: fed.enabled ? "active" : "optional_unbound",
        count: boundCount,
        detail: fed.enabled
          ? [
              fed.archiveDbEnabled ? `D1 ${fed.archiveDocsTable}/${fed.archiveFtsTable}` : null,
              fed.archiveVectorEnabled ? `Vectorize (${fed.archiveEmbeddingModel})` : null,
              "POST /federation/sync active"
            ]
              .filter(Boolean)
              .join(" · ")
          : "Unbound (opt-in) · Zero overhead when ARCHIVE_DB / ARCHIVE_VECTOR_INDEX are unset",
        lastActivityAt: 0
      } satisfies DashboardStorageEngine;
    })()
  ];

  const statusRank: Record<DashboardStorageEngine["status"], number> = {
    active: 0,
    idle: 1,
    optional_unbound: 2
  };
  storageEngines.sort(
    (a, b) =>
      statusRank[a.status] - statusRank[b.status] ||
      b.lastActivityAt - a.lastActivityAt ||
      b.count - a.count ||
      a.name.localeCompare(b.name)
  );
  const matrixRows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT namespace, memory_type, COUNT(*) AS c
       FROM memories
       WHERE superseded_by IS NULL
       GROUP BY namespace, memory_type
       ORDER BY namespace ASC`
    )
    .toArray();

  const matrixMap = new Map<string, NamespaceTypeMatrixRow>();
  for (const ns of config.namespaces) {
    matrixMap.set(ns, { namespace: ns, semantic: 0, procedural: 0, episodic_summary: 0, total: 0 });
  }
  const typeCounts = {
    semantic: 0,
    procedural: 0,
    episodic_summary: 0,
    retired: health.counts.supersededMemories
  };
  for (const r of matrixRows) {
    const ns = String(r.namespace);
    const mt = String(r.memory_type) as MemoryType;
    const count = Number(r.c ?? 0);
    if (!matrixMap.has(ns)) {
      matrixMap.set(ns, { namespace: ns, semantic: 0, procedural: 0, episodic_summary: 0, total: 0 });
    }
    const entry = matrixMap.get(ns)!;
    if (mt === "semantic" || mt === "procedural" || mt === "episodic_summary") {
      entry[mt] += count;
      typeCounts[mt] += count;
    }
    entry.total += count;
  }
  const namespaceTypeMatrix = Array.from(matrixMap.values()).sort(
    (a, b) => b.total - a.total || a.namespace.localeCompare(b.namespace)
  );

  // 5. Recent ADRs, Episodic Logs, Consolidation Runs, Mutations, Outcomes, Conflicts, Jobs
  const recentDecisions = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT decision_id, namespace, title, decision, rationale, status, superseded_by, source_event_ids_json, created_at
       FROM decisions
       WHERE status = 'active'
       ORDER BY created_at DESC
       LIMIT 30`
    )
    .toArray()
    .map(mapDecisionRow);

  const recentEpisodicLogs = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT log_id, session_id, client_id, event_type, payload, consolidated, created_at
       FROM episodic_logs
       ORDER BY log_id DESC
       LIMIT 40`
    )
    .toArray()
    .map(mapEpisodicRow);

  const recentConsolidationRuns: ConsolidationRunRow[] = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT run_id, digest_memory_id, events_count, clients_json, log_ids_json,
              digest_title, digest_content, trigger_source, created_at
       FROM consolidation_runs
       ORDER BY run_id DESC
       LIMIT 15`
    )
    .toArray()
    .map((row) => ({
      run_id: Number(row.run_id),
      digest_memory_id: asNullableString(row.digest_memory_id),
      events_count: Number(row.events_count ?? 0),
      clients_json: String(row.clients_json ?? "[]"),
      log_ids_json: String(row.log_ids_json ?? "[]"),
      digest_title: asNullableString(row.digest_title),
      digest_content: asNullableString(row.digest_content),
      trigger_source: String(row.trigger_source ?? "alarm"),
      created_at: Number(row.created_at ?? 0)
    }));

  const recentMutations = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT mutation_id, memory_id, namespace, memory_type, operation, client_id,
              old_title, old_content, old_summary, old_importance,
              old_source_event_ids_json, old_namespace, old_memory_type, old_metadata_json, old_source_uri,
              new_title, new_content, new_summary, new_importance, new_source_event_ids_json,
              source_uri, rolled_back, created_at
       FROM memory_mutations
       ORDER BY mutation_id DESC
       LIMIT 50`
    )
    .toArray()
    .map(mapMutationRow);

  const recentOutcomes = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT outcome_id, session_id, namespace, task_type, query, status, result_summary,
              failed_attempts, cited_memory_ids_json, verifier, evidence_uri,
              operator_feedback, client_id, created_at
       FROM outcomes
       ORDER BY created_at DESC
       LIMIT 30`
    )
    .toArray()
    .map(mapOutcomeRow);

  const pendingConflictsList = getConflicts(sql, { status: "pending", limit: 100 });
  const resolvedConflictsList = getConflicts(sql, { status: "resolved", limit: 100 });
  const conflicts = [...pendingConflictsList, ...resolvedConflictsList].sort(
    (a, b) => b.created_at - a.created_at || b.conflict_id - a.conflict_id
  );
  const pendingConflicts = queryScalar(
    sql,
    "SELECT COUNT(*) AS c FROM memory_conflicts WHERE status = 'pending'"
  );
  const resolvedConflicts = queryScalar(
    sql,
    "SELECT COUNT(*) AS c FROM memory_conflicts WHERE status = 'resolved'"
  );

  // 6. Top Knowledge Graph Subgraph for interactive canvas
  const graphNodes: DashboardGraphNode[] = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT entity_id, canonical_name, entity_type, namespace, pagerank_score
       FROM entities
       ORDER BY pagerank_score DESC, updated_at DESC
       LIMIT 60`
    )
    .toArray()
    .map((r) => ({
      entity_id: String(r.entity_id),
      canonical_name: String(r.canonical_name),
      entity_type: String(r.entity_type),
      namespace: String(r.namespace),
      pagerank_score: Number(r.pagerank_score ?? 1.0)
    }));

  const graphEdges: GraphNeighborhoodRow[] = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT e.edge_id,
              e.source_entity,
              COALESCE(s.canonical_name, e.source_entity) AS subject_name,
              COALESCE(s.entity_type, 'concept') AS subject_type,
              COALESCE(s.pagerank_score, 1.0) AS subject_pagerank,
              e.relation,
              e.target_entity,
              COALESCE(t.canonical_name, e.target_entity) AS object_name,
              COALESCE(t.entity_type, 'concept') AS object_type,
              COALESCE(t.pagerank_score, 1.0) AS object_pagerank,
              e.weight,
              1 AS hop_depth,
              (e.weight * (COALESCE(s.pagerank_score, 1.0) + COALESCE(t.pagerank_score, 1.0)) * 0.5) AS graph_salience,
              e.evidence_memory_id,
              e.namespace
       FROM edges e
       LEFT JOIN entities s ON s.entity_id = e.source_entity
       LEFT JOIN entities t ON t.entity_id = e.target_entity
       WHERE e.valid_until IS NULL
       ORDER BY graph_salience DESC, e.valid_from DESC
       LIMIT 100`
    )
    .toArray()
    .map((r) => ({
      edge_id: String(r.edge_id),
      source_entity: String(r.source_entity),
      subject_name: String(r.subject_name),
      subject_type: String(r.subject_type),
      subject_pagerank: Number(r.subject_pagerank ?? 1.0),
      relation: String(r.relation),
      target_entity: String(r.target_entity),
      object_name: String(r.object_name),
      object_type: String(r.object_type),
      object_pagerank: Number(r.object_pagerank ?? 1.0),
      weight: Number(r.weight ?? 1.0),
      hop_depth: Number(r.hop_depth ?? 1),
      graph_salience: Number(r.graph_salience ?? 1.0),
      evidence_memory_id: asNullableString(r.evidence_memory_id),
      namespace: String(r.namespace ?? "global")
    }));

  const asyncJobs = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT job_id, job_type, status, payload_json, result_json, error, attempts, created_at, updated_at
       FROM async_jobs
       ORDER BY created_at DESC
       LIMIT 25`
    )
    .toArray()
    .map(mapAsyncJobRow);

  return {
    health,
    configuredNamespaces: [...config.namespaces],
    defaultNamespace: config.defaultNamespace,
    clientSurfaces,
    storageEngines,
    namespaceTypeMatrix,
    typeCounts,
    recentDecisions,
    recentEpisodicLogs,
    recentConsolidationRuns,
    recentMutations,
    recentOutcomes,
    conflicts,
    conflictCounts: {
      pending: pendingConflicts,
      resolved: resolvedConflicts,
      total: pendingConflicts + resolvedConflicts
    },
    graph: {
      nodes: graphNodes,
      edges: graphEdges
    },
    asyncJobs,
    l2Stats: {
      totalEvents: l2Total,
      pendingEvents: l2Pending,
      consolidatedEvents: l2Consolidated,
      quarantinedEvents: l2Quarantined,
      ftsSyncedEvents: l2FtsSynced
    }
  };
}

/**
 * Server-paginated Memory Explorer with CQRS L2 provenance filtering (sourceEventId, hasSourceEvents)
 * and epistemic governance status filtering (validated, invalidated, unvalidated, failure_flagged).
 */
export function searchMemoriesPaginated(
  ctx: CoreContext,
  params: SearchMemoriesPaginatedParams = {}
): SearchMemoriesPaginatedResult {
  const { sql } = ctx;
  const limit = clampInt(params.limit, 1, 100, 24);
  const offset = clampInt(params.offset, 0, 100_000, 0);

  const clauses: string[] = [];
  const bindings: unknown[] = [];

  if (params.includeRetired !== true) {
    clauses.push("m.superseded_by IS NULL");
  }

  if (params.namespace && params.namespace.trim() && params.namespace !== "all") {
    clauses.push("m.namespace = ?");
    bindings.push(params.namespace.trim().toLowerCase());
  }

  if (
    params.memoryType &&
    (params.memoryType === "semantic" ||
      params.memoryType === "procedural" ||
      params.memoryType === "episodic_summary")
  ) {
    clauses.push("m.memory_type = ?");
    bindings.push(params.memoryType);
  }

  if (params.idPrefix && params.idPrefix.trim()) {
    clauses.push("m.id LIKE ? ESCAPE '\\'");
    bindings.push(`${escapeLike(params.idPrefix.trim())}%`);
  }

  if (params.sourceUriContains && params.sourceUriContains.trim()) {
    clauses.push("COALESCE(m.source_uri, '') LIKE ? ESCAPE '\\'");
    bindings.push(`%${escapeLike(params.sourceUriContains.trim())}%`);
  }

  if (params.query && params.query.trim()) {
    const pattern = `%${escapeLike(params.query.trim())}%`;
    clauses.push(
      "(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR COALESCE(m.summary, '') LIKE ? ESCAPE '\\' OR m.id LIKE ? ESCAPE '\\')"
    );
    bindings.push(pattern, pattern, pattern, pattern);
  }

  if (
    typeof params.sourceEventId === "number" &&
    Number.isInteger(params.sourceEventId) &&
    params.sourceEventId > 0
  ) {
    clauses.push(
      `COALESCE(m.source_event_ids_json, '[]') != '[]'
       AND EXISTS (
         SELECT 1
         FROM json_each(COALESCE(m.source_event_ids_json, '[]')) je
         WHERE CAST(je.value AS INTEGER) = ?
       )`
    );
    bindings.push(params.sourceEventId);
  }

  if (params.hasSourceEvents === "with_l2") {
    clauses.push("COALESCE(m.source_event_ids_json, '[]') != '[]'");
  } else if (params.hasSourceEvents === "without_l2") {
    clauses.push("COALESCE(m.source_event_ids_json, '[]') = '[]'");
  }

  if (params.validationState === "validated") {
    clauses.push("m.validated_count > 0");
  } else if (params.validationState === "invalidated") {
    clauses.push("m.invalidated_count > 0");
  } else if (params.validationState === "unvalidated") {
    clauses.push("m.validated_count = 0 AND m.invalidated_count = 0");
  } else if (params.validationState === "failure_flagged") {
    clauses.push(
      `EXISTS (
         SELECT 1
         FROM memory_conflicts mc
         WHERE (mc.existing_memory_id = m.id OR mc.new_memory_id = m.id)
           AND mc.conflict_type = 'outcome_failure_audit'
           AND mc.status = 'pending'
       )`
    );
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  let orderSql = "m.updated_at DESC, m.id ASC";
  switch (params.sortBy) {
    case "importance_desc":
      orderSql = "m.importance DESC, m.updated_at DESC";
      break;
    case "confidence_desc":
      orderSql = "m.confidence DESC, m.updated_at DESC";
      break;
    case "confidence_asc":
      orderSql = "m.confidence ASC, m.updated_at DESC";
      break;
    case "validated_desc":
      orderSql = "m.validated_count DESC, m.confidence DESC, m.updated_at DESC";
      break;
    case "invalidated_desc":
      orderSql = "m.invalidated_count DESC, m.confidence ASC, m.updated_at DESC";
      break;
    case "access_desc":
      orderSql = "m.access_count DESC, m.updated_at DESC";
      break;
    default:
      orderSql = "m.updated_at DESC, m.id ASC";
      break;
  }

  const totalRow = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT COUNT(*) AS c FROM memories m ${whereSql}`,
      ...bindings
    )
    .one();
  const total = Number(totalRow.c ?? 0);

  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT m.id, m.namespace, m.memory_type, m.title, m.content, m.summary, m.source_uri,
              m.token_count, m.importance, m.confidence, m.access_count,
              m.validated_count, m.invalidated_count, m.last_validated_at,
              m.superseded_by, m.metadata_json, m.source_event_ids_json,
              m.created_at, m.updated_at, m.last_accessed_at,
              (SELECT COUNT(*) FROM memory_conflicts mc
               WHERE (mc.existing_memory_id = m.id OR mc.new_memory_id = m.id)
                 AND mc.status = 'pending') AS pending_conflicts_count,
              (SELECT COUNT(*) FROM memory_conflicts mc
               WHERE (mc.existing_memory_id = m.id OR mc.new_memory_id = m.id)
                 AND mc.conflict_type = 'outcome_failure_audit'
                 AND mc.status = 'pending') AS failure_audit_count
       FROM memories m
       ${whereSql}
       ORDER BY ${orderSql}
       LIMIT ? OFFSET ?`,
      ...bindings,
      limit,
      offset
    )
    .toArray();

  const items: DashboardMemoryListItem[] = rows.map((row) => {
    const base = mapMemoryRecord(row);
    return {
      ...base,
      sourceEventIds: parseSourceEventIdsJson(base.source_event_ids_json),
      pendingConflictsCount: Number(row.pending_conflicts_count ?? 0),
      failureAuditCount: Number(row.failure_audit_count ?? 0)
    };
  });

  return {
    items,
    total,
    offset,
    limit,
    hasMore: offset + items.length < total
  };
}

/**
 * Retrieves full memory detail for the Tab 2 inline inspection & governance modal,
 * including L0/L1 -> L2 linked episodic events, linked conflicts, validations, and KG edges.
 */
export function getMemoryDetail(
  ctx: CoreContext,
  memoryId: string
): GetMemoryDetailResult | null {
  const trimmedId = memoryId.trim();
  if (!trimmedId) return null;

  const memory = getMemoryById(ctx.sql, trimmedId);
  if (!memory) return null;

  const sourceEventIds = parseSourceEventIdsJson(memory.source_event_ids_json);
  let linkedEvents: EpisodicLogRow[] = [];
  if (sourceEventIds.length > 0) {
    linkedEvents = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT log_id, session_id, client_id, event_type, payload, consolidated, created_at
         FROM episodic_logs
         WHERE log_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
         ORDER BY log_id ASC`,
        JSON.stringify(sourceEventIds)
      )
      .toArray()
      .map(mapEpisodicRow);
  }

  const linkedConflicts = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT conflict_id, run_id, namespace, conflict_type, severity,
              existing_memory_id, existing_title, existing_snippet, existing_edge_id, existing_decision_id,
              new_memory_id, new_title, new_snippet, new_edge_id,
              reason, suggested_action, merged_content_proposal,
              status, resolution_action, resolved_by, created_at, resolved_at
       FROM memory_conflicts
       WHERE existing_memory_id = ? OR new_memory_id = ?
       ORDER BY created_at DESC
       LIMIT 25`,
      trimmedId,
      trimmedId
    )
    .toArray()
    .map((row) => ({
      conflict_id: Number(row.conflict_id),
      run_id: asNullableNumber(row.run_id),
      namespace: String(row.namespace ?? "global"),
      conflict_type: String(row.conflict_type) as MemoryConflictRow["conflict_type"],
      severity: String(row.severity) as MemoryConflictRow["severity"],
      existing_memory_id: asNullableString(row.existing_memory_id),
      existing_title: asNullableString(row.existing_title),
      existing_snippet: asNullableString(row.existing_snippet),
      existing_edge_id: asNullableString(row.existing_edge_id),
      existing_decision_id: asNullableString(row.existing_decision_id),
      new_memory_id: asNullableString(row.new_memory_id),
      new_title: asNullableString(row.new_title),
      new_snippet: asNullableString(row.new_snippet),
      new_edge_id: asNullableString(row.new_edge_id),
      reason: String(row.reason ?? ""),
      suggested_action: String(row.suggested_action ?? "keep") as MemoryConflictRow["suggested_action"],
      merged_content_proposal: asNullableString(row.merged_content_proposal),
      status: String(row.status ?? "pending") as "pending" | "resolved",
      resolution_action: asNullableString(row.resolution_action) as MemoryConflictRow["resolution_action"],
      resolved_by: asNullableString(row.resolved_by),
      created_at: Number(row.created_at ?? 0),
      resolved_at: asNullableNumber(row.resolved_at)
    }));

  const validations = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT validation_id, memory_id, verdict, previous_confidence, new_confidence,
              evidence_uri, notes, client_id, observed_at, created_at
       FROM memory_validations
       WHERE memory_id = ?
       ORDER BY created_at DESC
       LIMIT 25`,
      trimmedId
    )
    .toArray()
    .map(mapValidationRow);

  const linkedEdges: GraphNeighborhoodRow[] = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT e.edge_id,
              e.source_entity,
              COALESCE(s.canonical_name, e.source_entity) AS subject_name,
              COALESCE(s.entity_type, 'concept') AS subject_type,
              COALESCE(s.pagerank_score, 1.0) AS subject_pagerank,
              e.relation,
              e.target_entity,
              COALESCE(t.canonical_name, e.target_entity) AS object_name,
              COALESCE(t.entity_type, 'concept') AS object_type,
              COALESCE(t.pagerank_score, 1.0) AS object_pagerank,
              e.weight,
              1 AS hop_depth,
              e.weight AS graph_salience,
              e.evidence_memory_id,
              e.namespace
       FROM edges e
       LEFT JOIN entities s ON s.entity_id = e.source_entity
       LEFT JOIN entities t ON t.entity_id = e.target_entity
       WHERE e.evidence_memory_id = ? AND e.valid_until IS NULL
       LIMIT 30`,
      trimmedId
    )
    .toArray()
    .map((r) => ({
      edge_id: String(r.edge_id),
      source_entity: String(r.source_entity),
      subject_name: String(r.subject_name),
      subject_type: String(r.subject_type),
      subject_pagerank: Number(r.subject_pagerank ?? 1.0),
      relation: String(r.relation),
      target_entity: String(r.target_entity),
      object_name: String(r.object_name),
      object_type: String(r.object_type),
      object_pagerank: Number(r.object_pagerank ?? 1.0),
      weight: Number(r.weight ?? 1.0),
      hop_depth: Number(r.hop_depth ?? 1),
      graph_salience: Number(r.graph_salience ?? 1.0),
      evidence_memory_id: asNullableString(r.evidence_memory_id),
      namespace: String(r.namespace ?? "global")
    }));

  return {
    memory,
    sourceEventIds,
    linkedEvents,
    linkedConflicts,
    validations,
    linkedEdges
  };
}

/**
 * Direct Namespace Classification Override & Persistence (Tab 4 & Tab 2 Modal).
 * Supports selecting by Memory IDs, L2 Source Event IDs, and Decision/ADR IDs.
 * Persists atomically across DO SQLite (memories, decisions, active KG edges, pending memory_conflicts),
 * writes lossless rollbackable UPDATE rows to memory_mutations, rebuilds FTS5, and migrates Vectorize partitions.
 */
export async function reassignNamespace(
  ctx: CoreContext,
  params: ReassignNamespaceParams
): Promise<ReassignNamespaceResult> {
  const targetNamespace = (params.targetNamespace || "").trim().toLowerCase();
  const dryRun = params.dryRun !== false;
  const reindexVectors = params.reindexVectors !== false;
  const updateEdges = params.updateEdges !== false;
  const allowProtected = params.allowProtected === true;
  const clientId = resolveClientId(params.clientId, undefined, "dashboard-operator");

  const emptyError = (error: string): ReassignNamespaceResult => ({
    ok: false,
    dryRun,
    targetNamespace,
    error,
    matchedMemories: 0,
    matchedDecisions: 0,
    alreadyInTargetCount: 0,
    skippedProtected: [],
    updatedMemories: 0,
    updatedDecisions: 0,
    updatedEdges: 0,
    updatedConflicts: 0,
    ftsRebuilt: false,
    vectorsUpdated: 0,
    vectorSyncFailed: 0,
    warnings: [],
    mutationIds: [],
    movedMemoryIds: [],
    movedDecisionIds: [],
    samples: []
  });

  if (!targetNamespace || !ctx.config.namespaceSet.has(targetNamespace)) {
    return emptyError(
      `Invalid targetNamespace '${targetNamespace}'. Allowed: ${ctx.config.namespaces.join(", ")}.`
    );
  }

  const memoryIds = Array.from(
    new Set((params.memoryIds ?? []).map((id) => String(id).trim()).filter(Boolean))
  ).slice(0, 200);
  const sourceEventIds = Array.from(
    new Set(
      (params.sourceEventIds ?? [])
        .map((n) => Math.floor(Number(n)))
        .filter((n) => Number.isFinite(n) && n > 0)
    )
  ).slice(0, 100);
  const decisionIds = Array.from(
    new Set((params.decisionIds ?? []).map((id) => String(id).trim()).filter(Boolean))
  ).slice(0, 100);

  if (memoryIds.length === 0 && sourceEventIds.length === 0 && decisionIds.length === 0) {
    return emptyError("Provide at least one memoryId, sourceEventId, or decisionId to reassign.");
  }

  const candidateMap = new Map<string, MemoryRecord>();
  if (memoryIds.length > 0) {
    const directRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT id, namespace, memory_type, title, content, summary, source_uri,
                token_count, importance, confidence, access_count,
                validated_count, invalidated_count, last_validated_at,
                superseded_by, metadata_json, source_event_ids_json,
                created_at, updated_at, last_accessed_at
         FROM memories
         WHERE id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(memoryIds)
      )
      .toArray();
    for (const r of directRows) {
      const mapped = mapMemoryRecord(r);
      candidateMap.set(mapped.id, mapped);
    }
  }

  if (sourceEventIds.length > 0) {
    const eventLinkedRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT id, namespace, memory_type, title, content, summary, source_uri,
                token_count, importance, confidence, access_count,
                validated_count, invalidated_count, last_validated_at,
                superseded_by, metadata_json, source_event_ids_json,
                created_at, updated_at, last_accessed_at
         FROM memories
         WHERE COALESCE(source_event_ids_json, '[]') != '[]'
           AND EXISTS (
             SELECT 1
             FROM json_each(COALESCE(memories.source_event_ids_json, '[]')) je
             WHERE CAST(je.value AS INTEGER) IN (
               SELECT CAST(value AS INTEGER) FROM json_each(?)
             )
           )`,
        JSON.stringify(sourceEventIds)
      )
      .toArray();
    for (const r of eventLinkedRows) {
      const mapped = mapMemoryRecord(r);
      candidateMap.set(mapped.id, mapped);
    }
  }

  const decisionMap = new Map<string, ActiveDecisionRow>();
  if (decisionIds.length > 0) {
    const dRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT decision_id, namespace, title, decision, rationale, status, superseded_by, source_event_ids_json, created_at
         FROM decisions
         WHERE decision_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(decisionIds)
      )
      .toArray();
    for (const d of dRows) {
      const mapped = mapDecisionRow(d);
      decisionMap.set(mapped.decision_id, mapped);
    }
  }

  if (sourceEventIds.length > 0) {
    const dEventRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT decision_id, namespace, title, decision, rationale, status, superseded_by, source_event_ids_json, created_at
         FROM decisions
         WHERE COALESCE(source_event_ids_json, '[]') != '[]'
           AND EXISTS (
             SELECT 1
             FROM json_each(COALESCE(decisions.source_event_ids_json, '[]')) je
             WHERE CAST(je.value AS INTEGER) IN (
               SELECT CAST(value AS INTEGER) FROM json_each(?)
             )
           )`,
        JSON.stringify(sourceEventIds)
      )
      .toArray();
    for (const d of dEventRows) {
      const mapped = mapDecisionRow(d);
      decisionMap.set(mapped.decision_id, mapped);
    }
  }

  let alreadyInTargetCount = 0;
  const skippedProtected: string[] = [];
  const memoriesToMove: MemoryRecord[] = [];
  const decisionsToMove: ActiveDecisionRow[] = [];
  const samples: ReassignNamespaceSample[] = [];

  for (const row of candidateMap.values()) {
    if (
      !allowProtected &&
      (isProtectedEntity(row.id, ctx.config) || isProtectedEntity(row.title, ctx.config))
    ) {
      skippedProtected.push(row.id);
      continue;
    }
    if (row.namespace === targetNamespace) {
      alreadyInTargetCount++;
      continue;
    }
    memoriesToMove.push(row);
    if (samples.length < 50) {
      samples.push({
        kind: "memory",
        id: row.id,
        from: row.namespace,
        to: targetNamespace,
        memoryType: row.memory_type,
        title: row.title.slice(0, 140),
        sourceEventIds: parseSourceEventIdsJson(row.source_event_ids_json)
      });
    }
  }

  for (const dec of decisionMap.values()) {
    if (dec.namespace === targetNamespace) {
      alreadyInTargetCount++;
      continue;
    }
    decisionsToMove.push(dec);
    if (samples.length < 50) {
      samples.push({
        kind: "decision",
        id: dec.decision_id,
        from: dec.namespace,
        to: targetNamespace,
        memoryType: "decision",
        title: dec.title.slice(0, 140),
        sourceEventIds: parseSourceEventIdsJson(dec.source_event_ids_json)
      });
    }
  }

  let updatedMemories = 0;
  let updatedDecisions = 0;
  let updatedEdges = 0;
  let updatedConflicts = 0;
  let ftsRebuilt = false;
  const mutationIds: number[] = [];

  if (!dryRun && (memoriesToMove.length > 0 || decisionsToMove.length > 0)) {
    const now = nowEpochSeconds();
    runSyncTransaction(ctx, () => {
      for (const m of memoriesToMove) {
        ctx.sql.exec(
          "UPDATE memories SET namespace = ?, updated_at = ? WHERE id = ?",
          targetNamespace,
          now,
          m.id
        );
        updatedMemories++;

        const mutId = logMutation(ctx.sql, {
          memoryId: m.id,
          operation: "UPDATE",
          namespace: targetNamespace,
          memoryType: m.memory_type,
          clientId,
          sourceUri: m.source_uri,
          createdAt: now,
          beforeData: {
            title: m.title,
            content: m.content,
            summary: m.summary,
            importance: m.importance,
            sourceEventIdsJson: m.source_event_ids_json ?? "[]",
            namespace: m.namespace,
            memoryType: m.memory_type,
            metadataJson: m.metadata_json,
            sourceUri: m.source_uri
          },
          afterData: {
            title: m.title,
            content: m.content,
            summary: m.summary,
            importance: m.importance,
            sourceEventIdsJson: m.source_event_ids_json ?? "[]",
            namespace: targetNamespace,
            memoryType: m.memory_type,
            metadataJson: m.metadata_json,
            sourceUri: m.source_uri
          }
        });
        mutationIds.push(mutId);

        const pendingConflicts = ctx.sql
          .exec<{ conflict_id: number }>(
            `SELECT conflict_id
             FROM memory_conflicts
             WHERE (existing_memory_id = ? OR new_memory_id = ?)
               AND status = 'pending'`,
            m.id,
            m.id
          )
          .toArray();
        for (const c of pendingConflicts) {
          ctx.sql.exec(
            "UPDATE memory_conflicts SET namespace = ? WHERE conflict_id = ?",
            targetNamespace,
            c.conflict_id
          );
          updatedConflicts++;
        }

        if (updateEdges) {
          const linked = ctx.sql
            .exec<{ edge_id: string; source_entity: string }>(
              "SELECT edge_id, source_entity FROM edges WHERE evidence_memory_id = ? AND valid_until IS NULL",
              m.id
            )
            .toArray();
          for (const e of linked) {
            if (!allowProtected && isProtectedEntity(e.edge_id, ctx.config)) continue;
            ctx.sql.exec(
              "UPDATE edges SET namespace = ? WHERE edge_id = ?",
              targetNamespace,
              e.edge_id
            );
            updatedEdges++;
            if (
              (allowProtected || !isProtectedEntity(e.source_entity, ctx.config)) &&
              /^(doc|file|symbol):/i.test(e.source_entity)
            ) {
              ctx.sql.exec(
                "UPDATE entities SET namespace = ? WHERE entity_id = ?",
                targetNamespace,
                e.source_entity
              );
            }
          }
        }
      }

      for (const d of decisionsToMove) {
        ctx.sql.exec(
          "UPDATE decisions SET namespace = ? WHERE decision_id = ?",
          targetNamespace,
          d.decision_id
        );
        updatedDecisions++;

        const decisionConflicts = ctx.sql
          .exec<{ conflict_id: number }>(
            "SELECT conflict_id FROM memory_conflicts WHERE existing_decision_id = ? AND status = 'pending'",
            d.decision_id
          )
          .toArray();
        for (const c of decisionConflicts) {
          ctx.sql.exec(
            "UPDATE memory_conflicts SET namespace = ? WHERE conflict_id = ?",
            targetNamespace,
            c.conflict_id
          );
          updatedConflicts++;
        }
      }

      if (memoriesToMove.length > 0) {
        ctx.sql.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
        ftsRebuilt = true;
      }
    });
  }

  let vectorsUpdated = 0;
  let vectorSyncFailed = 0;
  const warnings: string[] = [];
  const activeMemoriesToMove = memoriesToMove.filter((m) => m.superseded_by === null);
  if (!dryRun && reindexVectors && activeMemoriesToMove.length > 0) {
    for (const m of activeMemoriesToMove) {
      try {
        const text = [m.title, m.summary, m.content].filter(Boolean).join("\n\n");
        await upsertMemoryEmbedding(ctx, {
          id: m.id,
          text,
          namespace: targetNamespace,
          category: m.memory_type,
          importance: m.importance
        });
        vectorsUpdated++;
      } catch {
        // Keep SQLite + FTS5 reassignment committed; surface explicit warning so operator can reindex
        vectorSyncFailed++;
      }
    }
    if (vectorSyncFailed > 0) {
      warnings.push(
        `${vectorSyncFailed} of ${activeMemoriesToMove.length} active memory vector(s) failed to sync to Vectorize. SQLite & FTS5 were committed; run 'reindex_memories' to reconcile semantic search.`
      );
    }
  }

  return {
    ok: true,
    dryRun,
    targetNamespace,
    matchedMemories: memoriesToMove.length,
    matchedDecisions: decisionsToMove.length,
    alreadyInTargetCount,
    skippedProtected,
    updatedMemories,
    updatedDecisions,
    updatedEdges,
    updatedConflicts,
    ftsRebuilt,
    vectorsUpdated,
    vectorSyncFailed,
    warnings,
    mutationIds,
    movedMemoryIds: memoriesToMove.map((m) => m.id),
    movedDecisionIds: decisionsToMove.map((d) => d.decision_id),
    samples
  };
}

/**
 * Purges old consolidated episodic logs from L2 when explicitly requested by an operator.
 * Defaults to onlyConsolidated = true so pending logs are never accidentally dropped.
 */
export function purgeEpisodicLogs(
  ctx: CoreContext,
  params: PurgeEpisodicLogsParams = {}
): PurgeEpisodicLogsResult {
  const onlyConsolidated = params.onlyConsolidated !== false;
  const limit = clampInt(params.limit, 1, 5000, 500);
  const DEFAULT_PURGE_OLDER_THAN_HOURS = 72;
  const olderThanHours =
    typeof params.olderThanHours === "number" &&
    Number.isFinite(params.olderThanHours) &&
    params.olderThanHours >= 0
      ? params.olderThanHours
      : DEFAULT_PURGE_OLDER_THAN_HOURS;

  const clauses: string[] = [];
  const bindings: unknown[] = [];

  if (onlyConsolidated) {
    clauses.push("consolidated = 1");
  }
  if (olderThanHours > 0) {
    const cutoff = Math.floor(nowEpochSeconds() - olderThanHours * 3600);
    clauses.push("created_at <= ?");
    bindings.push(cutoff);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const candidateIds = ctx.sql
    .exec<{ log_id: number }>(
      `SELECT log_id FROM episodic_logs ${whereSql} ORDER BY log_id ASC LIMIT ?`,
      ...bindings,
      limit
    )
    .toArray()
    .map((r) => Number(r.log_id));

  if (candidateIds.length > 0) {
    runSyncTransaction(ctx, () => {
      ctx.sql.exec(
        "DELETE FROM episodic_logs WHERE log_id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))",
        JSON.stringify(candidateIds)
      );
    });
  }

  return {
    deletedCount: candidateIds.length,
    remainingPending: queryScalar(
      ctx.sql,
      "SELECT COUNT(*) AS c FROM episodic_logs WHERE consolidated = 0"
    ),
    remainingTotal: queryScalar(ctx.sql, "SELECT COUNT(*) AS c FROM episodic_logs")
  };
}
