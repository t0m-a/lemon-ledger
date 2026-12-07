import { inferNamespace, isProtectedEntity, normalizeNamespace, resolveClientId } from "../config";
import { assertContentAllowed } from "../denylist";
import { createLlmProvider } from "../llm-provider";
import type {
  ActiveDecisionRow,
  AuditContradictionsParams,
  ConflictAction,
  ConflictSeverity,
  ConflictType,
  GetConflictsParams,
  GetOutcomesParams,
  LogDecisionParams,
  LogDecisionResult,
  MemoryConflictRow,
  MemoryRecord,
  MemoryType,
  MutationAuditRow,
  MutationOperation,
  OutcomeRow,
  OutcomeStatus,
  OvernightDiffParams,
  OvernightDiffResult,
  RecordOutcomeParams,
  ResolveConflictParams,
  ResolveConflictResult,
  RollbackMutationParams,
  RollbackMutationResult,
  ValidateMemoryParams,
  ValidateMemoryResult,
  ConsolidationRunRow
} from "../types";
import { retireMemoryLinkedEdges } from "./graph";
import { parseSourceEventIdsJson, serializeSourceEventIds } from "./event-log";
import { buildSafeFts5Query } from "./retrieval";
import {
  deleteMemoryEmbeddings,
  deterministicId,
  estimateTokens,
  getMemoryById,
  runSyncTransaction,
  upsertMemoryEmbedding,
  type CoreContext
} from "./storage";

export interface MutationSnapshotInput {
  title?: string | null;
  content?: string | null;
  summary?: string | null;
  importance?: number | null;
  sourceEventIdsJson?: string | null;
  namespace?: string | null;
  memoryType?: string | null;
  metadataJson?: string | null;
  sourceUri?: string | null;
}

export interface LogMutationEntry {
  memoryId: string;
  operation: MutationOperation;
  namespace?: string;
  memoryType?: MemoryType | string;
  beforeData?: MutationSnapshotInput | null;
  afterData?: MutationSnapshotInput | null;
  clientId?: string;
  sourceUri?: string | null;
  reason?: string;
  createdAt?: number;
}

const VALID_CONFLICT_TYPES = new Set<ConflictType>([
  "semantic_contradiction",
  "triple_conflict",
  "adr_drift",
  "outcome_failure_audit"
]);
const VALID_CONFLICT_SEVERITIES = new Set<ConflictSeverity>(["low", "medium", "high"]);
const VALID_CONFLICT_ACTIONS = new Set<ConflictAction>([
  "keep",
  "supersede",
  "merge",
  "dismiss"
]);
const VALID_OUTCOME_STATUSES = new Set<OutcomeStatus>([
  "success",
  "partial",
  "failure",
  "abandoned"
]);
const VALID_MUTATION_OPS = new Set<MutationOperation>([
  "INSERT",
  "UPDATE",
  "DELETE",
  "CONSOLIDATE",
  "ROLLBACK"
]);
const DAEMON_CLIENT_IDS = new Set([
  "system",
  "alarm",
  "consolidation",
  "consolidation-daemon",
  "cron"
]);

function nowEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function asNullableString(val: SqlStorageValue | undefined): string | null {
  return val !== null && val !== undefined ? String(val) : null;
}

function asNullableNumber(val: SqlStorageValue | undefined): number | null {
  return val !== null && val !== undefined ? Number(val) : null;
}

function checkPolicy(ctx: CoreContext, texts: Array<string | undefined | null>): void {
  if (ctx.beforePersist) {
    ctx.beforePersist(texts);
  } else if (ctx.env.CONTENT_DENYLIST_B64) {
    assertContentAllowed(texts, ctx.env.CONTENT_DENYLIST_B64);
  }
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

function mapConflictRow(row: Record<string, SqlStorageValue>): MemoryConflictRow {
  return {
    conflict_id: Number(row.conflict_id),
    run_id: asNullableNumber(row.run_id),
    namespace: String(row.namespace ?? "global"),
    conflict_type: String(row.conflict_type ?? "semantic_contradiction") as ConflictType,
    severity: String(row.severity ?? "medium") as ConflictSeverity,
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
    suggested_action: String(row.suggested_action ?? "supersede") as ConflictAction,
    merged_content_proposal: asNullableString(row.merged_content_proposal),
    status: String(row.status ?? "pending") as "pending" | "resolved",
    resolution_action: asNullableString(row.resolution_action) as ConflictAction | null,
    resolved_by: asNullableString(row.resolved_by),
    created_at: Number(row.created_at ?? 0),
    resolved_at: asNullableNumber(row.resolved_at)
  };
}

function mapOutcomeRow(row: Record<string, SqlStorageValue>): OutcomeRow {
  return {
    outcome_id: String(row.outcome_id),
    session_id: String(row.session_id),
    namespace: String(row.namespace ?? "global"),
    task_type: String(row.task_type),
    query: String(row.query),
    status: String(row.status) as OutcomeStatus,
    result_summary: String(row.result_summary),
    failed_attempts: asNullableString(row.failed_attempts),
    cited_memory_ids_json: String(row.cited_memory_ids_json ?? "[]"),
    verifier: asNullableString(row.verifier),
    evidence_uri: asNullableString(row.evidence_uri),
    operator_feedback: asNullableNumber(row.operator_feedback),
    client_id: String(row.client_id ?? "mcp-client"),
    created_at: Number(row.created_at ?? 0)
  };
}

function mapMutationRow(row: Record<string, SqlStorageValue>): MutationAuditRow {
  return {
    mutation_id: Number(row.mutation_id),
    memory_id: String(row.memory_id),
    namespace: String(row.namespace ?? "global"),
    memory_type: String(row.memory_type ?? "semantic"),
    operation: String(row.operation) as MutationOperation,
    client_id: String(row.client_id ?? "mcp-client"),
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

function mapConsolidationRunRow(row: Record<string, SqlStorageValue>): ConsolidationRunRow {
  return {
    run_id: Number(row.run_id),
    digest_memory_id: asNullableString(row.digest_memory_id),
    events_count: Number(row.events_count ?? 0),
    clients_json: String(row.clients_json ?? "[]"),
    log_ids_json: String(row.log_ids_json ?? "[]"),
    digest_title: asNullableString(row.digest_title),
    digest_content: asNullableString(row.digest_content),
    trigger_source: String(row.trigger_source ?? "alarm"),
    created_at: Number(row.created_at ?? 0)
  };
}

export function logMutation(sql: SqlStorage, entry: LogMutationEntry): number {
  const memoryId = (entry.memoryId ?? "").trim();
  if (!memoryId) {
    throw new Error("logMutation requires a non-empty memoryId");
  }
  if (!VALID_MUTATION_OPS.has(entry.operation)) {
    throw new Error(`Unsupported mutation operation: ${String(entry.operation)}`);
  }

  const namespace = (entry.namespace ?? "global").trim().toLowerCase() || "global";
  const memoryType = (entry.memoryType ?? "semantic").trim() || "semantic";
  const clientId = resolveClientId(entry.clientId, undefined, "mcp-client");
  const createdAt =
    typeof entry.createdAt === "number" && Number.isFinite(entry.createdAt)
      ? Math.trunc(entry.createdAt)
      : nowEpochSeconds();

  const before = entry.beforeData ?? null;
  const after = entry.afterData ?? null;

  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `INSERT INTO memory_mutations (
         memory_id, namespace, memory_type, operation, client_id,
         old_title, old_content, old_summary, old_importance, old_source_event_ids_json,
         old_namespace, old_memory_type, old_metadata_json, old_source_uri,
         new_title, new_content, new_summary, new_importance, new_source_event_ids_json,
         source_uri, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING mutation_id`,
      memoryId,
      namespace,
      memoryType,
      entry.operation,
      clientId,
      before?.title ?? null,
      before?.content ?? null,
      before?.summary ?? null,
      before?.importance ?? null,
      before?.sourceEventIdsJson ?? null,
      before?.namespace ?? null,
      before?.memoryType ?? null,
      before?.metadataJson ?? null,
      before?.sourceUri ?? null,
      after?.title ?? null,
      after?.content ?? null,
      after?.summary ?? null,
      after?.importance ?? null,
      after?.sourceEventIdsJson ?? null,
      entry.sourceUri ?? null,
      createdAt
    )
    .toArray();

  if (rows.length === 0 || rows[0].mutation_id === null || rows[0].mutation_id === undefined) {
    throw new Error("Failed to insert mutation audit row");
  }
  return Number(rows[0].mutation_id);
}

export async function logDecision(
  ctx: CoreContext,
  params: LogDecisionParams
): Promise<LogDecisionResult> {
  const title = (params.title ?? "").trim();
  const decision = (params.decision ?? "").trim();
  const rationale = (params.rationale ?? "").trim();
  if (!title || !decision || !rationale) {
    throw new Error("logDecision requires non-empty title, decision, and rationale");
  }

  const explicitId = params.decisionId?.trim();
  const supersedesId = params.supersedes?.trim() || null;

  checkPolicy(ctx, [explicitId, title, decision, rationale, supersedesId]);

  const namespace = inferNamespace(`${title}\n${decision}\n${rationale}`, ctx.config, params.namespace);
  const decisionId =
    explicitId ||
    (await deterministicId("adr", `${namespace}\n${title}\n${decision}\n${crypto.randomUUID()}`));
  const now = nowEpochSeconds();

  if (supersedesId && supersedesId === decisionId) {
    throw new Error(`ADR '${decisionId}' cannot supersede itself`);
  }

  runSyncTransaction(ctx, () => {
    const existingRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT decision_id FROM decisions WHERE decision_id = ? LIMIT 1",
        decisionId
      )
      .toArray();
    if (existingRows.length > 0) {
      throw new Error(`ADR '${decisionId}' already exists; ADRs are immutable`);
    }

    if (supersedesId) {
      const targetRows = ctx.sql
        .exec<Record<string, SqlStorageValue>>(
          "SELECT decision_id, status FROM decisions WHERE decision_id = ? LIMIT 1",
          supersedesId
        )
        .toArray();
      if (targetRows.length === 0) {
        throw new Error(`Cannot supersede missing ADR '${supersedesId}'`);
      }
      if (String(targetRows[0].status) === "superseded") {
        throw new Error(`ADR '${supersedesId}' is already superseded`);
      }
    }

    const sourceEventIdsJson = serializeSourceEventIds(params.sourceEventIds);

    ctx.sql.exec(
      `INSERT INTO decisions (
         decision_id, namespace, title, decision, rationale, status, superseded_by, source_event_ids_json, created_at
       ) VALUES (?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
      decisionId,
      namespace,
      title,
      decision,
      rationale,
      sourceEventIdsJson,
      now
    );

    if (supersedesId) {
      ctx.sql.exec(
        "UPDATE decisions SET status = 'superseded', superseded_by = ? WHERE decision_id = ?",
        decisionId,
        supersedesId
      );
    }
  });

  return {
    decisionId,
    namespace,
    status: "active",
    supersededDecisionId: supersedesId
  };
}

export function getActiveDecisions(
  sql: SqlStorage,
  namespace?: string,
  limit = 25
): ActiveDecisionRow[] {
  const ns = (namespace ?? "global").trim().toLowerCase() || "global";
  const cappedLimit = clampInt(limit, 1, 200, 25);

  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT decision_id, namespace, title, decision, rationale, status, superseded_by, source_event_ids_json, created_at
       FROM decisions
       WHERE status = 'active'
         AND (? = 'global' OR namespace = ? OR namespace = 'global')
       ORDER BY created_at DESC, decision_id ASC
       LIMIT ?`,
      ns,
      ns,
      cappedLimit
    )
    .toArray();

  return rows.map(mapDecisionRow);
}

interface ParsedConflictCandidate {
  conflictType: ConflictType;
  severity: ConflictSeverity;
  existingMemoryId: string | null;
  existingDecisionId: string | null;
  reason: string;
  suggestedAction: ConflictAction;
  mergedContentProposal: string | null;
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  return trimmed;
}

function parseLlmConflictOutput(rawText: string): ParsedConflictCandidate[] {
  const cleaned = stripMarkdownFences(rawText);
  if (!cleaned) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const firstBracket = cleaned.indexOf("[");
    const lastBracket = cleaned.lastIndexOf("]");
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    let slice = "";
    if (
      firstBracket !== -1 &&
      lastBracket > firstBracket &&
      (firstBrace === -1 || firstBracket < firstBrace)
    ) {
      slice = cleaned.slice(firstBracket, lastBracket + 1);
    } else if (firstBrace !== -1 && lastBrace > firstBrace) {
      slice = cleaned.slice(firstBrace, lastBrace + 1);
    }
    if (!slice) return [];
    try {
      parsed = JSON.parse(slice);
    } catch {
      return [];
    }
  }

  let items: unknown[] = [];
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.conflicts)) {
      items = obj.conflicts;
    } else if (
      typeof obj.conflictType === "string" ||
      typeof obj.type === "string" ||
      typeof obj.reason === "string"
    ) {
      items = [obj];
    }
  }

  const results: ParsedConflictCandidate[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
    if (!reason) continue;

    const rawType =
      typeof rec.conflictType === "string"
        ? rec.conflictType.trim()
        : typeof rec.type === "string"
          ? rec.type.trim()
          : "";
    const conflictType: ConflictType = VALID_CONFLICT_TYPES.has(rawType as ConflictType)
      ? (rawType as ConflictType)
      : "semantic_contradiction";

    const rawSeverity = typeof rec.severity === "string" ? rec.severity.trim() : "";
    const severity: ConflictSeverity = VALID_CONFLICT_SEVERITIES.has(
      rawSeverity as ConflictSeverity
    )
      ? (rawSeverity as ConflictSeverity)
      : "medium";

    const rawAction = typeof rec.suggestedAction === "string" ? rec.suggestedAction.trim() : "";
    const suggestedAction: ConflictAction = VALID_CONFLICT_ACTIONS.has(
      rawAction as ConflictAction
    )
      ? (rawAction as ConflictAction)
      : "supersede";

    const existingMemoryId =
      typeof rec.existingMemoryId === "string" && rec.existingMemoryId.trim()
        ? rec.existingMemoryId.trim()
        : null;
    const existingDecisionId =
      typeof rec.existingDecisionId === "string" && rec.existingDecisionId.trim()
        ? rec.existingDecisionId.trim()
        : null;
    const mergedContentProposal =
      typeof rec.mergedContentProposal === "string" && rec.mergedContentProposal.trim()
        ? rec.mergedContentProposal.trim()
        : null;

    results.push({
      conflictType,
      severity,
      existingMemoryId,
      existingDecisionId,
      reason,
      suggestedAction,
      mergedContentProposal
    });
  }

  return results;
}

function snippetOf(text: string | null | undefined, maxLen = 280): string | null {
  if (!text) return null;
  const compact = text.trim().replace(/\s+/g, " ");
  if (!compact) return null;
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 3)}...`;
}

function mapRawMemoryRow(row: Record<string, SqlStorageValue>): MemoryRecord {
  return {
    id: String(row.id),
    namespace: String(row.namespace ?? "global"),
    memory_type: String(row.memory_type ?? "semantic") as MemoryType,
    title: String(row.title ?? ""),
    content: String(row.content ?? ""),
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

interface PendingConflictInsert {
  namespace: string;
  conflictType: ConflictType;
  severity: ConflictSeverity;
  existingMemoryId: string | null;
  existingTitle: string | null;
  existingSnippet: string | null;
  existingEdgeId: string | null;
  existingDecisionId: string | null;
  newMemoryId: string | null;
  newTitle: string | null;
  newSnippet: string | null;
  newEdgeId: string | null;
  reason: string;
  suggestedAction: ConflictAction;
  mergedContentProposal: string | null;
}

function hasExistingPendingConflict(sql: SqlStorage, candidate: PendingConflictInsert): boolean {
  if (candidate.existingMemoryId && candidate.newMemoryId) {
    const rows = sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT conflict_id
         FROM memory_conflicts
         WHERE (status = 'pending' OR (status = 'resolved' AND resolution_action = 'dismiss'))
           AND conflict_type = ?
           AND (
             (existing_memory_id = ? AND new_memory_id = ?)
             OR (existing_memory_id = ? AND new_memory_id = ?)
           )
         LIMIT 1`,
        candidate.conflictType,
        candidate.existingMemoryId,
        candidate.newMemoryId,
        candidate.newMemoryId,
        candidate.existingMemoryId
      )
      .toArray();
    return rows.length > 0;
  }

  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT conflict_id
       FROM memory_conflicts
       WHERE (status = 'pending' OR (status = 'resolved' AND resolution_action = 'dismiss'))
         AND namespace = ?
         AND conflict_type = ?
         AND COALESCE(existing_memory_id, '') = ?
         AND COALESCE(existing_decision_id, '') = ?
         AND COALESCE(new_memory_id, '') = ?
       LIMIT 1`,
      candidate.namespace,
      candidate.conflictType,
      candidate.existingMemoryId ?? "",
      candidate.existingDecisionId ?? "",
      candidate.newMemoryId ?? ""
    )
    .toArray();
  return rows.length > 0;
}

export async function auditContradictions(
  ctx: CoreContext,
  params: AuditContradictionsParams = {}
): Promise<{ conflictsDetected: number; conflicts: MemoryConflictRow[] }> {
  const now = nowEpochSeconds();
  const hours =
    typeof params.hours === "number" && Number.isFinite(params.hours) && params.hours > 0
      ? params.hours
      : 24;
  const sinceEpoch = Math.floor(now - hours * 3600);
  const limit = clampInt(params.limit, 1, 100, 20);
  const requestedNs = params.namespace?.trim()
    ? normalizeNamespace(params.namespace, ctx.config)
    : null;

  let targets: MemoryRecord[] = [];
  if (params.memoryId && params.memoryId.trim()) {
    const mem = getMemoryById(ctx.sql, params.memoryId.trim());
    if (mem && mem.superseded_by === null) {
      targets = [mem];
    }
  } else {
    const rows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT id, namespace, memory_type, title, content, summary, source_uri,
                token_count, importance, confidence, access_count, validated_count,
                invalidated_count, last_validated_at, superseded_by, metadata_json,
                source_event_ids_json, created_at, updated_at, last_accessed_at
         FROM memories
         WHERE superseded_by IS NULL
           AND updated_at >= ?
           AND (? IS NULL OR namespace = ?)
         ORDER BY updated_at DESC, created_at DESC, rowid DESC
         LIMIT ?`,
        sinceEpoch,
        requestedNs,
        requestedNs,
        limit
      )
      .toArray();
    targets = rows.map(mapRawMemoryRow);
  }

  if (targets.length === 0) {
    return { conflictsDetected: 0, conflicts: [] };
  }

  let llmProvider = ctx.llm ?? null;
  if (!llmProvider) {
    try {
      llmProvider = createLlmProvider(ctx.env, ctx.config);
    } catch {
      llmProvider = null;
    }
  }

  const proposals: PendingConflictInsert[] = [];
  const seenPairsInRun = new Set<string>();

  const targetRowidMap = new Map<string, number>();
  for (const t of targets) {
    const r = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT rowid FROM memories WHERE id = ? LIMIT 1",
        t.id
      )
      .toArray();
    targetRowidMap.set(t.id, r.length > 0 ? Number(r[0].rowid ?? 0) : 0);
  }

  for (const target of targets) {
    // 1. Deterministic check: same-title divergent active memory
    const sameTitlePeers = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT rowid AS _rowid, id, namespace, memory_type, title, content, summary, source_uri,
                token_count, importance, confidence, access_count, validated_count,
                invalidated_count, last_validated_at, superseded_by, metadata_json,
                source_event_ids_json, created_at, updated_at, last_accessed_at
         FROM memories
         WHERE superseded_by IS NULL
           AND id != ?
           AND (namespace = ? OR namespace = 'global' OR ? = 'global')
           AND LOWER(TRIM(title)) = LOWER(TRIM(?))
           AND content != ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT 5`,
        target.id,
        target.namespace,
        target.namespace,
        target.title,
        target.content
      )
      .toArray();

    const targetRowid = targetRowidMap.get(target.id) ?? 0;

    for (const peerRow of sameTitlePeers) {
      const peer = mapRawMemoryRow(peerRow);
      const peerRowid = Number(peerRow._rowid ?? 0);
      const peerIsOlder =
        peer.created_at < target.created_at ||
        (peer.created_at === target.created_at && peerRowid < targetRowid);
      const existingMem = peerIsOlder ? peer : target;
      const newerMem = existingMem.id === peer.id ? target : peer;
      const pairKey = `semantic_contradiction|${existingMem.id}|${newerMem.id}`;
      if (seenPairsInRun.has(pairKey)) continue;
      seenPairsInRun.add(pairKey);

      proposals.push({
        namespace: newerMem.namespace,
        conflictType: "semantic_contradiction",
        severity: "high",
        existingMemoryId: existingMem.id,
        existingTitle: existingMem.title,
        existingSnippet: snippetOf(existingMem.content),
        existingEdgeId: null,
        existingDecisionId: null,
        newMemoryId: newerMem.id,
        newTitle: newerMem.title,
        newSnippet: snippetOf(newerMem.content),
        newEdgeId: null,
        reason: `Active memories '${existingMem.id}' and '${newerMem.id}' share title '${newerMem.title}' with divergent content.`,
        suggestedAction: "supersede",
        mergedContentProposal: null
      });
    }

    // 2. LLM-assisted contradiction & ADR drift check
    if (!llmProvider) continue;

    const peerMap = new Map<string, MemoryRecord>();
    const peerRowidMap = new Map<string, number>();
    const ftsQuery = buildSafeFts5Query(`${target.title} ${target.content}`);
    if (ftsQuery) {
      try {
        const peerRows = ctx.sql
          .exec<Record<string, SqlStorageValue>>(
            `SELECT m.rowid AS _rowid, m.id, m.namespace, m.memory_type, m.title, m.content, m.summary, m.source_uri,
                    m.token_count, m.importance, m.confidence, m.access_count, m.validated_count,
                    m.invalidated_count, m.last_validated_at, m.superseded_by, m.metadata_json,
                    m.source_event_ids_json, m.created_at, m.updated_at, m.last_accessed_at
             FROM memories_fts f
             JOIN memories m ON m.rowid = f.rowid
             WHERE memories_fts MATCH ?
               AND m.id != ?
               AND m.superseded_by IS NULL
               AND (m.namespace = ? OR m.namespace = 'global' OR ? = 'global')
             ORDER BY rank
             LIMIT 8`,
            ftsQuery,
            target.id,
            target.namespace,
            target.namespace
          )
          .toArray();
        for (const r of peerRows) {
          const m = mapRawMemoryRow(r);
          peerMap.set(m.id, m);
          peerRowidMap.set(m.id, Number(r._rowid ?? 0));
        }
      } catch {
        // Ignore FTS edge cases
      }
    }

    const activeDecisions = getActiveDecisions(ctx.sql, target.namespace, 10);
    const decisionMap = new Map<string, ActiveDecisionRow>();
    for (const d of activeDecisions) {
      decisionMap.set(d.decision_id, d);
    }

    if (peerMap.size === 0 && decisionMap.size === 0) {
      continue;
    }

    const promptPayload = {
      targetMemory: {
        id: target.id,
        namespace: target.namespace,
        title: target.title,
        content: target.content.slice(0, 1200)
      },
      peerMemories: Array.from(peerMap.values()).map((p) => ({
        id: p.id,
        title: p.title,
        content: p.content.slice(0, 800)
      })),
      activeDecisions: activeDecisions.map((d) => ({
        decisionId: d.decision_id,
        title: d.title,
        decision: d.decision.slice(0, 600)
      }))
    };

    try {
      const llmRes = await llmProvider.chat({
        jsonMode: true,
        temperature: 0.1,
        maxTokens: 900,
        messages: [
          {
            role: "system",
            content:
              "You audit a knowledge ledger for genuine contradictions or ADR drift. Return ONLY a JSON array of conflicts (or [] if none). Each item must have: conflictType ('semantic_contradiction'|'triple_conflict'|'adr_drift'), severity ('low'|'medium'|'high'), existingMemoryId (string|null), existingDecisionId (string|null), reason (string), suggestedAction ('keep'|'supersede'|'merge'|'dismiss'), mergedContentProposal (string|null). Only cite IDs present in peerMemories or activeDecisions."
          },
          {
            role: "user",
            content: JSON.stringify(promptPayload)
          }
        ]
      });

      const parsed = parseLlmConflictOutput(llmRes.text);
      for (const item of parsed) {
        if (item.conflictType === "adr_drift") {
          const adr = item.existingDecisionId ? decisionMap.get(item.existingDecisionId) : undefined;
          if (!adr) continue;
          const pairKey = `adr_drift|${adr.decision_id}|${target.id}`;
          if (seenPairsInRun.has(pairKey)) continue;
          seenPairsInRun.add(pairKey);

          proposals.push({
            namespace: target.namespace,
            conflictType: "adr_drift",
            severity: item.severity,
            existingMemoryId: null,
            existingTitle: adr.title,
            existingSnippet: snippetOf(adr.decision),
            existingEdgeId: null,
            existingDecisionId: adr.decision_id,
            newMemoryId: target.id,
            newTitle: target.title,
            newSnippet: snippetOf(target.content),
            newEdgeId: null,
            reason: item.reason,
            suggestedAction: item.suggestedAction,
            mergedContentProposal: item.mergedContentProposal
          });
        } else {
          const peer = item.existingMemoryId ? peerMap.get(item.existingMemoryId) : undefined;
          const adr =
            !peer && item.existingDecisionId ? decisionMap.get(item.existingDecisionId) : undefined;
          if (!peer && !adr) continue;

          if (peer) {
            const peerRowid = peerRowidMap.get(peer.id) ?? 0;
            const peerIsOlder =
              peer.created_at < target.created_at ||
              (peer.created_at === target.created_at && peerRowid < targetRowid);
            const existingMem = peerIsOlder ? peer : target;
            const newerMem = existingMem.id === peer.id ? target : peer;
            const pairKey = `${item.conflictType}|${existingMem.id}|${newerMem.id}`;
            const reverseKey = `${item.conflictType}|${newerMem.id}|${existingMem.id}`;
            if (seenPairsInRun.has(pairKey) || seenPairsInRun.has(reverseKey)) continue;
            seenPairsInRun.add(pairKey);

            proposals.push({
              namespace: newerMem.namespace,
              conflictType: item.conflictType,
              severity: item.severity,
              existingMemoryId: existingMem.id,
              existingTitle: existingMem.title,
              existingSnippet: snippetOf(existingMem.content),
              existingEdgeId: null,
              existingDecisionId: null,
              newMemoryId: newerMem.id,
              newTitle: newerMem.title,
              newSnippet: snippetOf(newerMem.content),
              newEdgeId: null,
              reason: item.reason,
              suggestedAction: item.suggestedAction,
              mergedContentProposal: item.mergedContentProposal
            });
          } else if (adr) {
            const pairKey = `${item.conflictType}|${adr.decision_id}|${target.id}`;
            if (seenPairsInRun.has(pairKey)) continue;
            seenPairsInRun.add(pairKey);

            proposals.push({
              namespace: target.namespace,
              conflictType: item.conflictType,
              severity: item.severity,
              existingMemoryId: null,
              existingTitle: adr.title,
              existingSnippet: snippetOf(adr.decision),
              existingEdgeId: null,
              existingDecisionId: adr.decision_id,
              newMemoryId: target.id,
              newTitle: target.title,
              newSnippet: snippetOf(target.content),
              newEdgeId: null,
              reason: item.reason,
              suggestedAction: item.suggestedAction,
              mergedContentProposal: item.mergedContentProposal
            });
          }
        }
      }
    } catch {
      // Gracefully degrade on LLM errors or malformed outputs without blocking consolidation
    }
  }

  if (proposals.length === 0) {
    return { conflictsDetected: 0, conflicts: [] };
  }

  const runId =
    typeof params.runId === "number" && Number.isFinite(params.runId)
      ? Math.trunc(params.runId)
      : null;

  const inserted = runSyncTransaction(ctx, () => {
    const created: MemoryConflictRow[] = [];
    for (const p of proposals) {
      if (hasExistingPendingConflict(ctx.sql, p)) {
        continue;
      }

      const rows = ctx.sql
        .exec<Record<string, SqlStorageValue>>(
          `INSERT INTO memory_conflicts (
             run_id, namespace, conflict_type, severity,
             existing_memory_id, existing_title, existing_snippet, existing_edge_id, existing_decision_id,
             new_memory_id, new_title, new_snippet, new_edge_id,
             reason, suggested_action, merged_content_proposal,
             status, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
           RETURNING *`,
          runId,
          p.namespace,
          p.conflictType,
          p.severity,
          p.existingMemoryId,
          p.existingTitle,
          p.existingSnippet,
          p.existingEdgeId,
          p.existingDecisionId,
          p.newMemoryId,
          p.newTitle,
          p.newSnippet,
          p.newEdgeId,
          p.reason,
          p.suggestedAction,
          p.mergedContentProposal,
          now
        )
        .toArray();
      if (rows.length > 0) {
        created.push(mapConflictRow(rows[0]));
      }
    }
    return created;
  });

  return {
    conflictsDetected: inserted.length,
    conflicts: inserted
  };
}

export function getConflicts(sql: SqlStorage, params: GetConflictsParams = {}): MemoryConflictRow[] {
  const status = params.status ?? "pending";
  const limit = clampInt(params.limit, 1, 200, 50);
  const clauses: string[] = [];
  const bindings: unknown[] = [];

  if (status !== "all") {
    clauses.push("status = ?");
    bindings.push(status);
  }
  if (params.namespace && params.namespace.trim()) {
    clauses.push("namespace = ?");
    bindings.push(params.namespace.trim().toLowerCase());
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT conflict_id, run_id, namespace, conflict_type, severity,
              existing_memory_id, existing_title, existing_snippet, existing_edge_id, existing_decision_id,
              new_memory_id, new_title, new_snippet, new_edge_id,
              reason, suggested_action, merged_content_proposal,
              status, resolution_action, resolved_by, created_at, resolved_at
       FROM memory_conflicts
       ${whereSql}
       ORDER BY created_at DESC, conflict_id DESC
       LIMIT ?`,
      ...bindings,
      limit
    )
    .toArray();

  return rows.map(mapConflictRow);
}

export async function resolveConflict(
  ctx: CoreContext,
  params: ResolveConflictParams
): Promise<ResolveConflictResult> {
  if (typeof params.conflictId !== "number" || !Number.isInteger(params.conflictId)) {
    throw new Error("resolveConflict requires an integer conflictId");
  }
  if (!VALID_CONFLICT_ACTIONS.has(params.action)) {
    throw new Error(`Invalid conflict resolution action: ${String(params.action)}`);
  }

  const clientId = resolveClientId(params.clientId, undefined, "mcp-client");
  const now = nowEpochSeconds();

  const preRow = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT conflict_id, run_id, namespace, conflict_type, severity,
              existing_memory_id, existing_title, existing_snippet, existing_edge_id, existing_decision_id,
              new_memory_id, new_title, new_snippet, new_edge_id,
              reason, suggested_action, merged_content_proposal,
              status, resolution_action, resolved_by, created_at, resolved_at
       FROM memory_conflicts
       WHERE conflict_id = ?
       LIMIT 1`,
      params.conflictId
    )
    .toArray();

  if (preRow.length === 0) {
    throw new Error(`Conflict ${params.conflictId} not found`);
  }
  const initialConflict = mapConflictRow(preRow[0]);
  if (initialConflict.status === "resolved") {
    throw new Error(`Conflict ${params.conflictId} is already resolved`);
  }

  let mergedText = "";
  if (params.action === "merge") {
    mergedText = (params.mergedContent ?? initialConflict.merged_content_proposal ?? "").trim();
    if (!mergedText) {
      throw new Error("resolveConflict with action 'merge' requires non-empty mergedContent");
    }
    checkPolicy(ctx, [mergedText]);
  }

  const toDeleteVectors: string[] = [];
  const toUpsertVectors: Array<{
    id: string;
    text: string;
    namespace: string;
    category: string;
    importance: number;
  }> = [];

  const txResult = runSyncTransaction(ctx, () => {
    const conflictRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT conflict_id, run_id, namespace, conflict_type, severity,
                existing_memory_id, existing_title, existing_snippet, existing_edge_id, existing_decision_id,
                new_memory_id, new_title, new_snippet, new_edge_id,
                reason, suggested_action, merged_content_proposal,
                status, resolution_action, resolved_by, created_at, resolved_at
         FROM memory_conflicts
         WHERE conflict_id = ?
         LIMIT 1`,
        params.conflictId
      )
      .toArray();

    if (conflictRows.length === 0) {
      throw new Error(`Conflict ${params.conflictId} not found`);
    }
    const conflict = mapConflictRow(conflictRows[0]);
    if (conflict.status === "resolved") {
      throw new Error(`Conflict ${params.conflictId} is already resolved`);
    }

    const affectedMemoryIds: string[] = [];
    const mutationIds: number[] = [];

    const existingMem = conflict.existing_memory_id
      ? getMemoryById(ctx.sql, conflict.existing_memory_id)
      : null;
    const newMem = conflict.new_memory_id
      ? getMemoryById(ctx.sql, conflict.new_memory_id)
      : null;

    if (params.action === "keep") {
      if (newMem && newMem.superseded_by === null) {
        const supersedeTarget = existingMem ? existingMem.id : newMem.id;
        ctx.sql.exec(
          "UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ? AND superseded_by IS NULL",
          supersedeTarget,
          now,
          newMem.id
        );
        retireMemoryLinkedEdges(ctx, newMem.id);
        const mutationId = logMutation(ctx.sql, {
          memoryId: newMem.id,
          namespace: newMem.namespace,
          memoryType: newMem.memory_type,
          operation: "DELETE",
          clientId,
          beforeData: {
            title: newMem.title,
            content: newMem.content,
            summary: newMem.summary,
            importance: newMem.importance,
            sourceEventIdsJson: newMem.source_event_ids_json ?? "[]"
          },
          afterData: null,
          sourceUri: newMem.source_uri,
          createdAt: now
        });
        affectedMemoryIds.push(newMem.id);
        mutationIds.push(mutationId);
        toDeleteVectors.push(newMem.id);
      }

      if (conflict.new_edge_id) {
        ctx.sql.exec(
          "UPDATE edges SET valid_until = ? WHERE edge_id = ? AND valid_until IS NULL",
          now,
          conflict.new_edge_id
        );
      }
    } else if (params.action === "supersede") {
      if (existingMem && existingMem.superseded_by === null) {
        const supersedeTarget = newMem ? newMem.id : existingMem.id;
        ctx.sql.exec(
          "UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ? AND superseded_by IS NULL",
          supersedeTarget,
          now,
          existingMem.id
        );
        retireMemoryLinkedEdges(ctx, existingMem.id);
        const mutationId = logMutation(ctx.sql, {
          memoryId: existingMem.id,
          namespace: existingMem.namespace,
          memoryType: existingMem.memory_type,
          operation: "DELETE",
          clientId,
          beforeData: {
            title: existingMem.title,
            content: existingMem.content,
            summary: existingMem.summary,
            importance: existingMem.importance,
            sourceEventIdsJson: existingMem.source_event_ids_json ?? "[]"
          },
          afterData: null,
          sourceUri: existingMem.source_uri,
          createdAt: now
        });
        affectedMemoryIds.push(existingMem.id);
        mutationIds.push(mutationId);
        toDeleteVectors.push(existingMem.id);
      }

      if (conflict.existing_decision_id) {
        ctx.sql.exec(
          "UPDATE decisions SET status = 'superseded' WHERE decision_id = ? AND status = 'active'",
          conflict.existing_decision_id
        );
      }

      if (conflict.existing_edge_id) {
        ctx.sql.exec(
          "UPDATE edges SET valid_until = ? WHERE edge_id = ? AND valid_until IS NULL",
          now,
          conflict.existing_edge_id
        );
      }
    } else if (params.action === "merge") {
      const targetMem =
        (existingMem && existingMem.superseded_by === null ? existingMem : null) ??
        (newMem && newMem.superseded_by === null ? newMem : null) ??
        existingMem ??
        newMem;
      if (targetMem) {
        const otherMem =
          existingMem && targetMem.id === existingMem.id
            ? newMem
            : newMem && targetMem.id === newMem.id
              ? existingMem
              : null;
        const newTokens = estimateTokens(
          [targetMem.title, mergedText, targetMem.summary ?? ""].filter(Boolean).join("\n")
        );
        const mergedSourceEventIdsJson = serializeSourceEventIds([
          ...parseSourceEventIdsJson(targetMem.source_event_ids_json),
          ...parseSourceEventIdsJson(otherMem?.source_event_ids_json)
        ]);
        ctx.sql.exec(
          "UPDATE memories SET content = ?, token_count = ?, source_event_ids_json = ?, superseded_by = NULL, updated_at = ? WHERE id = ?",
          mergedText,
          newTokens,
          mergedSourceEventIdsJson,
          now,
          targetMem.id
        );
        const mutationId = logMutation(ctx.sql, {
          memoryId: targetMem.id,
          namespace: targetMem.namespace,
          memoryType: targetMem.memory_type,
          operation: "UPDATE",
          clientId,
          beforeData: {
            title: targetMem.title,
            content: targetMem.content,
            summary: targetMem.summary,
            importance: targetMem.importance,
            sourceEventIdsJson: targetMem.source_event_ids_json ?? "[]"
          },
          afterData: {
            title: targetMem.title,
            content: mergedText,
            summary: targetMem.summary,
            importance: targetMem.importance,
            sourceEventIdsJson: mergedSourceEventIdsJson
          },
          sourceUri: targetMem.source_uri,
          createdAt: now
        });
        affectedMemoryIds.push(targetMem.id);
        mutationIds.push(mutationId);
        toUpsertVectors.push({
          id: targetMem.id,
          text: [targetMem.title, targetMem.summary ?? "", mergedText].filter(Boolean).join("\n"),
          namespace: targetMem.namespace,
          category: targetMem.memory_type,
          importance: targetMem.importance
        });

        if (otherMem && otherMem.id !== targetMem.id && otherMem.superseded_by === null) {
          ctx.sql.exec(
            "UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ? AND superseded_by IS NULL",
            targetMem.id,
            now,
            otherMem.id
          );
          retireMemoryLinkedEdges(ctx, otherMem.id);
          const retireMutId = logMutation(ctx.sql, {
            memoryId: otherMem.id,
            namespace: otherMem.namespace,
            memoryType: otherMem.memory_type,
            operation: "DELETE",
            clientId,
            beforeData: {
              title: otherMem.title,
              content: otherMem.content,
              summary: otherMem.summary,
              importance: otherMem.importance,
              sourceEventIdsJson: otherMem.source_event_ids_json ?? "[]"
            },
            afterData: null,
            sourceUri: otherMem.source_uri,
            createdAt: now
          });
          affectedMemoryIds.push(otherMem.id);
          mutationIds.push(retireMutId);
          toDeleteVectors.push(otherMem.id);
        }
      } else {
        const mergedId = `mem_merged_${conflict.conflict_id}_${now}`;
        const mergedTitle = conflict.existing_title ?? conflict.new_title ?? "Merged Memory";
        const newTokens = estimateTokens(`${mergedTitle}\n${mergedText}`);
        const ns = normalizeNamespace(conflict.namespace, ctx.config);
        ctx.sql.exec(
          `INSERT INTO memories (
             id, namespace, memory_type, title, content, summary, source_uri,
             token_count, importance, confidence, metadata_json, source_event_ids_json, created_at, updated_at, last_accessed_at
           ) VALUES (?, ?, 'semantic', ?, ?, NULL, NULL, ?, 0.6, 1.0, '{}', '[]', ?, ?, ?)`,
          mergedId,
          ns,
          mergedTitle,
          mergedText,
          newTokens,
          now,
          now,
          now
        );
        const mutationId = logMutation(ctx.sql, {
          memoryId: mergedId,
          namespace: ns,
          memoryType: "semantic",
          operation: "INSERT",
          clientId,
          beforeData: null,
          afterData: {
            title: mergedTitle,
            content: mergedText,
            summary: null,
            importance: 0.6
          },
          createdAt: now
        });
        affectedMemoryIds.push(mergedId);
        mutationIds.push(mutationId);
        toUpsertVectors.push({
          id: mergedId,
          text: `${mergedTitle}\n${mergedText}`,
          namespace: ns,
          category: "semantic",
          importance: 0.6
        });
      }
    }

    ctx.sql.exec(
      `UPDATE memory_conflicts
       SET status = 'resolved',
           resolution_action = ?,
           resolved_by = ?,
           resolved_at = ?
       WHERE conflict_id = ?`,
      params.action,
      clientId,
      now,
      conflict.conflict_id
    );

    return { affectedMemoryIds, mutationIds };
  });

  if (toDeleteVectors.length > 0) {
    try {
      await deleteMemoryEmbeddings(ctx, toDeleteVectors);
    } catch {
      // Best-effort post-commit vector sync
    }
  }
  for (const vec of toUpsertVectors) {
    try {
      await upsertMemoryEmbedding(ctx, vec);
    } catch {
      // Best-effort post-commit vector sync
    }
  }

  return {
    conflictId: params.conflictId,
    action: params.action,
    status: "resolved",
    affectedMemoryIds: txResult.affectedMemoryIds,
    mutationIds: txResult.mutationIds
  };
}

interface StageFailureOutcomeAuditInput {
  outcomeId: string;
  namespace: string;
  citedIds: string[];
  query: string;
  resultSummary: string;
  failedAttempts: string | null;
  runId: number | null;
  now: number;
}

/**
 * Closed-loop helper: stages high-severity `outcome_failure_audit` rows in `memory_conflicts`
 * for cited active memories when a task outcome fails or receives negative operator feedback,
 * skipping protected entities and avoiding duplicate pending audits for the same memory.
 */
function stageFailureOutcomeAuditsInTx(
  ctx: CoreContext,
  input: StageFailureOutcomeAuditInput
): number {
  if (input.citedIds.length === 0) return 0;

  const rows = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT id, namespace, title, content
       FROM memories
       WHERE id IN (SELECT value FROM json_each(?))
         AND superseded_by IS NULL`,
      JSON.stringify(input.citedIds)
    )
    .toArray();

  let staged = 0;
  for (const row of rows) {
    const memId = String(row.id);
    const memNamespace = String(row.namespace ?? input.namespace);
    const memTitle = String(row.title ?? "");
    const memContent = String(row.content ?? "");

    if (isProtectedEntity(memId, ctx.config) || isProtectedEntity(memTitle, ctx.config)) {
      continue;
    }

    const outcomeTitle = `Failure Outcome ${input.outcomeId}`;
    const existingRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT COUNT(*) AS c
         FROM memory_conflicts
         WHERE existing_memory_id = ?
           AND conflict_type = 'outcome_failure_audit'
           AND (
             status = 'pending'
             OR (status = 'resolved' AND new_title = ?)
           )`,
        memId,
        outcomeTitle
      )
      .toArray();
    if (Number(existingRows[0]?.c ?? 0) > 0) {
      continue;
    }

    const reasonParts = [
      `Closed-loop failure outcome (${input.outcomeId}) cited this memory during a failed task: "${input.query.slice(0, 180)}".`,
      `Result: ${input.resultSummary.slice(0, 260)}`
    ];
    if (input.failedAttempts) {
      reasonParts.push(`Failed attempts: ${input.failedAttempts.slice(0, 220)}`);
    }
    reasonParts.push(
      "Re-verify against raw L2 episodic_logs via query_event_log and supersede or keep."
    );

    ctx.sql.exec(
      `INSERT INTO memory_conflicts (
         run_id, namespace, conflict_type, severity,
         existing_memory_id, existing_title, existing_snippet,
         new_memory_id, new_title, new_snippet,
         reason, suggested_action, status, created_at
       ) VALUES (?, ?, 'outcome_failure_audit', 'high', ?, ?, ?, NULL, ?, ?, ?, 'supersede', 'pending', ?)`,
      input.runId,
      memNamespace || input.namespace,
      memId,
      memTitle,
      snippetOf(memContent, 320),
      `Failure Outcome ${input.outcomeId}`,
      snippetOf(input.resultSummary, 320),
      reasonParts.join(" "),
      input.now
    );
    staged++;
  }

  return staged;
}

/**
 * Scans recent failure / negative-feedback outcomes during nocturnal consolidation and stages
 * any unflagged cited active memories as high-severity `outcome_failure_audit` conflicts for
 * L2 re-verification.
 */
export function auditFailureOutcomes(
  ctx: CoreContext,
  options: { runId?: number | null; hours?: number; limit?: number } = {}
): number {
  const now = nowEpochSeconds();
  const hours =
    typeof options.hours === "number" && Number.isFinite(options.hours) && options.hours > 0
      ? options.hours
      : 24;
  const limit = clampInt(options.limit, 1, 200, 50);
  const sinceEpoch = Math.floor(now - hours * 3600);

  const failureRows = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT outcome_id, namespace, query, result_summary, failed_attempts, cited_memory_ids_json
       FROM outcomes
       WHERE (status = 'failure' OR operator_feedback = -1)
         AND created_at >= ?
       ORDER BY created_at DESC, outcome_id ASC
       LIMIT ?`,
      sinceEpoch,
      limit
    )
    .toArray();

  if (failureRows.length === 0) return 0;

  return runSyncTransaction(ctx, () => {
    let totalStaged = 0;
    for (const row of failureRows) {
      let citedIds: string[] = [];
      try {
        const parsed = JSON.parse(String(row.cited_memory_ids_json ?? "[]"));
        if (Array.isArray(parsed)) {
          citedIds = Array.from(
            new Set(parsed.map((item) => String(item).trim()).filter(Boolean))
          );
        }
      } catch {
        citedIds = [];
      }
      if (citedIds.length === 0) continue;

      totalStaged += stageFailureOutcomeAuditsInTx(ctx, {
        outcomeId: String(row.outcome_id),
        namespace: String(row.namespace ?? "global"),
        citedIds,
        query: String(row.query ?? ""),
        resultSummary: String(row.result_summary ?? ""),
        failedAttempts: asNullableString(row.failed_attempts),
        runId: options.runId ?? null,
        now
      });
    }
    return totalStaged;
  });
}

export async function recordOutcome(
  ctx: CoreContext,
  params: RecordOutcomeParams
): Promise<OutcomeRow> {
  const sessionId = (params.sessionId ?? "").trim();
  const taskType = (params.taskType ?? "").trim();
  const query = (params.query ?? "").trim();
  const resultSummary = (params.resultSummary ?? "").trim();

  if (!sessionId || !taskType || !query || !resultSummary) {
    throw new Error(
      "recordOutcome requires non-empty sessionId, taskType, query, and resultSummary"
    );
  }
  if (!VALID_OUTCOME_STATUSES.has(params.status)) {
    throw new Error(`Invalid outcome status: ${String(params.status)}`);
  }

  let operatorFeedback: number | null = null;
  if (params.operatorFeedback !== undefined && params.operatorFeedback !== null) {
    if (
      params.operatorFeedback !== -1 &&
      params.operatorFeedback !== 0 &&
      params.operatorFeedback !== 1
    ) {
      throw new Error("operatorFeedback must be -1, 0, or 1");
    }
    operatorFeedback = params.operatorFeedback;
  }

  const failedAttempts = params.failedAttempts?.trim() || null;
  const verifier = params.verifier?.trim() || null;
  const evidenceUri = params.evidenceUri?.trim() || null;

  checkPolicy(ctx, [
    params.outcomeId,
    sessionId,
    taskType,
    query,
    resultSummary,
    failedAttempts,
    verifier,
    evidenceUri,
    ...(params.citedMemoryIds ?? [])
  ]);

  const namespace = inferNamespace(`${taskType}\n${query}\n${resultSummary}`, ctx.config, params.namespace);
  const clientId = resolveClientId(params.clientId, undefined, "mcp-client");
  const citedMemoryIds = Array.from(
    new Set((params.citedMemoryIds ?? []).map((id) => id.trim()).filter(Boolean))
  );
  const citedJson = JSON.stringify(citedMemoryIds);
  const outcomeId =
    params.outcomeId?.trim() ||
    (await deterministicId(
      "out",
      `${namespace}\n${sessionId}\n${taskType}\n${crypto.randomUUID()}`
    ));
  const now = nowEpochSeconds();

  const row = runSyncTransaction(ctx, () => {
    const inserted = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `INSERT INTO outcomes (
           outcome_id, session_id, namespace, task_type, query, status,
           result_summary, failed_attempts, cited_memory_ids_json,
           verifier, evidence_uri, operator_feedback, client_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
        outcomeId,
        sessionId,
        namespace,
        taskType,
        query,
        params.status,
        resultSummary,
        failedAttempts,
        citedJson,
        verifier,
        evidenceUri,
        operatorFeedback,
        clientId,
        now
      )
      .toArray();

    // Apply conservative bounded confidence calibration ONLY when backed by an explicit verifier or operatorFeedback
    const hasExternalVerification = Boolean(verifier) || operatorFeedback !== null;
    if (citedMemoryIds.length > 0 && hasExternalVerification) {
      const isPositive =
        params.status === "success" &&
        (operatorFeedback === 1 || (operatorFeedback === null && Boolean(verifier)));
      const isNegative = params.status === "failure" && operatorFeedback === -1;

      if (isPositive || isNegative) {
        const matchedRows = ctx.sql
          .exec<Record<string, SqlStorageValue>>(
            `SELECT id FROM memories
             WHERE id IN (SELECT value FROM json_each(?))
               AND superseded_by IS NULL`,
            citedJson
          )
          .toArray();

        for (const matched of matchedRows) {
          const memId = String(matched.id);
          if (isPositive) {
            ctx.sql.exec(
              `UPDATE memories
               SET validated_count = validated_count + 1,
                   last_validated_at = ?,
                   confidence = MIN(1.0, ROUND(confidence + 0.05, 4))
               WHERE id = ?`,
              now,
              memId
            );
          } else {
            ctx.sql.exec(
              `UPDATE memories
               SET invalidated_count = invalidated_count + 1,
                   last_validated_at = ?,
                   confidence = MAX(0.2, ROUND(confidence - 0.10, 4))
               WHERE id = ?`,
              now,
              memId
            );
          }
        }
      }
    }

    // Closed-loop failure-outcome governance: stage high-severity L2 re-verification conflicts
    // for cited active memories whenever a task fails or receives negative operator feedback.
    if (citedMemoryIds.length > 0 && (params.status === "failure" || operatorFeedback === -1)) {
      stageFailureOutcomeAuditsInTx(ctx, {
        outcomeId,
        namespace,
        citedIds: citedMemoryIds,
        query,
        resultSummary,
        failedAttempts,
        runId: null,
        now
      });
    }

    if (params.logEpisodic === true) {
      const episodicPayload = JSON.stringify({
        outcomeId,
        namespace,
        taskType,
        status: params.status,
        query,
        resultSummary,
        citedMemoryIds
      });
      ctx.sql.exec(
        `INSERT INTO episodic_logs (session_id, client_id, event_type, payload, consolidated, created_at)
         VALUES (?, ?, 'observation', ?, 0, ?)`,
        sessionId,
        clientId,
        episodicPayload,
        now
      );
    }

    return mapOutcomeRow(inserted[0]);
  });

  return row;
}

export async function getOutcomes(
  ctxOrSql: CoreContext | SqlStorage,
  params: GetOutcomesParams = {}
): Promise<OutcomeRow[]> {
  const sql = "sql" in ctxOrSql ? ctxOrSql.sql : ctxOrSql;
  const config = "config" in ctxOrSql ? ctxOrSql.config : undefined;
  const clauses: string[] = [];
  const bindings: unknown[] = [];

  if (params.namespace && params.namespace.trim()) {
    const ns = config
      ? normalizeNamespace(params.namespace, config)
      : params.namespace.trim().toLowerCase();
    clauses.push("namespace = ?");
    bindings.push(ns);
  }
  if (params.status && params.status !== "all") {
    clauses.push("status = ?");
    bindings.push(params.status);
  }
  if (typeof params.hours === "number" && Number.isFinite(params.hours) && params.hours > 0) {
    const sinceEpoch = Math.floor(nowEpochSeconds() - params.hours * 3600);
    clauses.push("created_at >= ?");
    bindings.push(sinceEpoch);
  }

  const limit = clampInt(params.limit, 1, 200, 50);
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT outcome_id, session_id, namespace, task_type, query, status,
              result_summary, failed_attempts, cited_memory_ids_json,
              verifier, evidence_uri, operator_feedback, client_id, created_at
       FROM outcomes
       ${whereSql}
       ORDER BY created_at DESC, outcome_id ASC
       LIMIT ?`,
      ...bindings,
      limit
    )
    .toArray();

  return rows.map(mapOutcomeRow);
}

export async function validateMemory(
  ctx: CoreContext,
  params: ValidateMemoryParams
): Promise<ValidateMemoryResult> {
  const memoryId = (params.memoryId ?? "").trim();
  if (!memoryId) {
    throw new Error("validateMemory requires a non-empty memoryId");
  }
  if (
    params.verdict !== "confirmed" &&
    params.verdict !== "weakened" &&
    params.verdict !== "invalid"
  ) {
    throw new Error(`Invalid validation verdict: ${String(params.verdict)}`);
  }

  const evidenceUri = params.evidenceUri?.trim() || null;
  const notes = params.notes?.trim() || null;
  checkPolicy(ctx, [evidenceUri, notes]);

  const clientId = resolveClientId(params.clientId, undefined, "mcp-validate");
  const now = nowEpochSeconds();
  const observedAt =
    typeof params.observedAt === "number" && Number.isFinite(params.observedAt)
      ? Math.trunc(params.observedAt)
      : now;

  const txResult = runSyncTransaction(ctx, () => {
    const mem = getMemoryById(ctx.sql, memoryId);
    if (!mem) {
      throw new Error(`Memory '${memoryId}' not found`);
    }

    const previousConfidence = clamp01(mem.confidence);
    let newConfidence: number;
    if (params.verdict === "confirmed") {
      newConfidence = Math.min(1.0, Math.round((previousConfidence + 0.1) * 10000) / 10000);
    } else if (params.verdict === "weakened") {
      const decayed = Math.round(previousConfidence * 0.7 * 10000) / 10000;
      newConfidence =
        previousConfidence < 0.05 ? Math.max(0, decayed) : Math.max(0.05, decayed);
    } else {
      newConfidence = 0.0;
    }

    const validatedDelta = params.verdict === "confirmed" ? 1 : 0;
    const invalidatedDelta = params.verdict === "confirmed" ? 0 : 1;

    ctx.sql.exec(
      `UPDATE memories
       SET confidence = ?,
           validated_count = validated_count + ?,
           invalidated_count = invalidated_count + ?,
           last_validated_at = ?,
           updated_at = ?
       WHERE id = ?`,
      newConfidence,
      validatedDelta,
      invalidatedDelta,
      observedAt,
      now,
      memoryId
    );

    let autoRetired = false;
    if (
      params.verdict === "invalid" &&
      params.autoRetireOnInvalid === true &&
      mem.superseded_by === null
    ) {
      ctx.sql.exec(
        "UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ? AND superseded_by IS NULL",
        memoryId,
        now,
        memoryId
      );
      retireMemoryLinkedEdges(ctx, memoryId);
      logMutation(ctx.sql, {
        memoryId,
        namespace: mem.namespace,
        memoryType: mem.memory_type,
        operation: "DELETE",
        clientId,
        beforeData: {
          title: mem.title,
          content: mem.content,
          summary: mem.summary,
          importance: mem.importance
        },
        afterData: null,
        sourceUri: mem.source_uri,
        createdAt: now
      });
      autoRetired = true;
    }

    const valRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `INSERT INTO memory_validations (
           memory_id, verdict, previous_confidence, new_confidence,
           evidence_uri, notes, client_id, observed_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING validation_id`,
        memoryId,
        params.verdict,
        previousConfidence,
        newConfidence,
        evidenceUri,
        notes,
        clientId,
        observedAt,
        now
      )
      .toArray();

    return {
      validationId: Number(valRows[0].validation_id),
      previousConfidence,
      newConfidence,
      autoRetired
    };
  });

  if (txResult.autoRetired && ctx.env.VECTOR_INDEX) {
    try {
      await deleteMemoryEmbeddings(ctx, [memoryId]);
    } catch {
      // Best-effort vector deletion
    }
  }

  return {
    validationId: txResult.validationId,
    memoryId,
    verdict: params.verdict,
    previousConfidence: txResult.previousConfidence,
    newConfidence: txResult.newConfidence,
    autoRetired: txResult.autoRetired
  };
}

export async function getOvernightDiff(
  ctx: CoreContext,
  params: OvernightDiffParams = {}
): Promise<OvernightDiffResult> {
  const lookbackHours =
    typeof params.hours === "number" && Number.isFinite(params.hours) && params.hours > 0
      ? params.hours
      : 24;
  const now = nowEpochSeconds();
  const sinceEpoch = Math.floor(now - lookbackHours * 3600);
  const limit = clampInt(params.limit, 1, 500, 100);

  const clauses: string[] = ["created_at >= ?"];
  const bindings: unknown[] = [sinceEpoch];

  if (params.clientId && params.clientId.trim()) {
    clauses.push("client_id = ?");
    bindings.push(params.clientId.trim());
  }

  let normalizedNs: string | null = null;
  if (params.namespace && params.namespace.trim()) {
    normalizedNs = normalizeNamespace(params.namespace, ctx.config);
    clauses.push("namespace = ?");
    bindings.push(normalizedNs);
  }

  if (params.memoryId && params.memoryId.trim()) {
    clauses.push("memory_id = ?");
    bindings.push(params.memoryId.trim());
  }

  if (params.operation && params.operation !== "ALL") {
    clauses.push("operation = ?");
    bindings.push(params.operation);
  }

  if (params.excludeDaemons === true) {
    const daemonPlaceholders = Array.from(DAEMON_CLIENT_IDS).map(() => "?").join(", ");
    clauses.push(
      `operation != 'CONSOLIDATE' AND LOWER(client_id) NOT LIKE '%daemon%' AND LOWER(client_id) NOT IN (${daemonPlaceholders})`
    );
    for (const daemonId of DAEMON_CLIENT_IDS) {
      bindings.push(daemonId);
    }
  }

  const mutationRows = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT mutation_id, memory_id, namespace, memory_type, operation, client_id,
              old_title, old_content, old_summary, old_importance, old_source_event_ids_json,
              old_namespace, old_memory_type, old_metadata_json, old_source_uri,
              new_title, new_content, new_summary, new_importance, new_source_event_ids_json,
              source_uri, rolled_back, created_at
       FROM memory_mutations
       WHERE ${clauses.join(" AND ")}
       ORDER BY created_at DESC, mutation_id DESC
       LIMIT ?`,
      ...bindings,
      limit
    )
    .toArray();

  const runRows = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT run_id, digest_memory_id, events_count, clients_json, log_ids_json,
              digest_title, digest_content, trigger_source, created_at
       FROM consolidation_runs
       WHERE created_at >= ?
       ORDER BY created_at DESC, run_id DESC
       LIMIT 20`,
      sinceEpoch
    )
    .toArray();

  const decisionRows = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT decision_id, namespace, title, decision, rationale, status, superseded_by, created_at
       FROM decisions
       WHERE created_at >= ?
         AND (? IS NULL OR namespace = ?)
       ORDER BY created_at DESC, decision_id ASC
       LIMIT 25`,
      sinceEpoch,
      normalizedNs,
      normalizedNs
    )
    .toArray();

  const pendingConflictRow = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT COUNT(*) AS c
       FROM memory_conflicts
       WHERE status = 'pending'
         AND (? IS NULL OR namespace = ?)`,
      normalizedNs,
      normalizedNs
    )
    .one();

  return {
    lookbackHours,
    sinceEpoch,
    mutations: mutationRows.map(mapMutationRow),
    consolidationRuns: runRows.map(mapConsolidationRunRow),
    recentDecisions: decisionRows.map(mapDecisionRow),
    pendingConflictsCount: Number(pendingConflictRow.c ?? 0)
  };
}

export async function rollbackMutation(
  ctx: CoreContext,
  params: RollbackMutationParams
): Promise<RollbackMutationResult> {
  const hasMutationId =
    params.mutationId !== undefined && params.mutationId !== null;
  const memoryIdParam = params.memoryId?.trim() || "";

  if (hasMutationId && (!Number.isInteger(params.mutationId) || Number(params.mutationId) <= 0)) {
    throw new Error("rollbackMutation mutationId must be a positive integer");
  }
  if (!hasMutationId && !memoryIdParam) {
    throw new Error("rollbackMutation requires either mutationId or memoryId");
  }

  const clientId = resolveClientId(params.clientId, undefined, "mcp-rollback");
  const now = nowEpochSeconds();

  const txResult = runSyncTransaction(ctx, () => {
    let targetRow: Record<string, SqlStorageValue> | undefined;

    if (hasMutationId) {
      const rows = ctx.sql
        .exec<Record<string, SqlStorageValue>>(
          `SELECT mutation_id, memory_id, namespace, memory_type, operation, client_id,
                  old_title, old_content, old_summary, old_importance, old_source_event_ids_json,
                  old_namespace, old_memory_type, old_metadata_json, old_source_uri,
                  new_title, new_content, new_summary, new_importance, new_source_event_ids_json,
                  source_uri, rolled_back, created_at
           FROM memory_mutations
           WHERE mutation_id = ?
           LIMIT 1`,
          params.mutationId
        )
        .toArray();
      targetRow = rows[0];
    } else {
      const rows = ctx.sql
        .exec<Record<string, SqlStorageValue>>(
          `SELECT mutation_id, memory_id, namespace, memory_type, operation, client_id,
                  old_title, old_content, old_summary, old_importance, old_source_event_ids_json,
                  old_namespace, old_memory_type, old_metadata_json, old_source_uri,
                  new_title, new_content, new_summary, new_importance, new_source_event_ids_json,
                  source_uri, rolled_back, created_at
           FROM memory_mutations
           WHERE memory_id = ?
             AND rolled_back = 0
             AND operation != 'ROLLBACK'
           ORDER BY mutation_id DESC
           LIMIT 1`,
          memoryIdParam
        )
        .toArray();
      targetRow = rows[0];

      if (!targetRow) {
        const anyRows = ctx.sql
          .exec<Record<string, SqlStorageValue>>(
            "SELECT mutation_id FROM memory_mutations WHERE memory_id = ? LIMIT 1",
            memoryIdParam
          )
          .toArray();
        if (anyRows.length > 0) {
          throw new Error(
            `No unrolled-back mutable mutation found for memory '${memoryIdParam}'`
          );
        }
      }
    }

    if (!targetRow) {
      throw new Error(
        hasMutationId
          ? `Mutation ${params.mutationId} not found`
          : `No mutations found for memory '${memoryIdParam}'`
      );
    }

    const mutation = mapMutationRow(targetRow);
    if (mutation.rolled_back === 1) {
      throw new Error(`Mutation ${mutation.mutation_id} has already been rolled back`);
    }
    if (mutation.operation === "ROLLBACK") {
      throw new Error(`Mutation ${mutation.mutation_id} is a ROLLBACK audit entry and cannot be rolled back`);
    }

    // Enforce strict LIFO ordering: reject out-of-order rollback if newer unrolled mutations exist
    const latestRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT MAX(mutation_id) AS max_id
         FROM memory_mutations
         WHERE memory_id = ?
           AND rolled_back = 0
           AND operation != 'ROLLBACK'`,
        mutation.memory_id
      )
      .toArray();
    const latestId =
      latestRows.length > 0 && latestRows[0].max_id !== null && latestRows[0].max_id !== undefined
        ? Number(latestRows[0].max_id)
        : null;
    if (latestId !== null && mutation.mutation_id !== latestId) {
      throw new Error(
        `Cannot roll back mutation ${mutation.mutation_id} for memory '${mutation.memory_id}': newer unrolled mutation ${latestId} must be rolled back first`
      );
    }

    let vectorAction: "delete" | "upsert" = "upsert";
    let vectorPayload: {
      id: string;
      text: string;
      namespace: string;
      category: string;
      importance: number;
    } | null = null;
    let rollbackBefore: MutationSnapshotInput | null = null;
    let rollbackAfter: MutationSnapshotInput | null = null;

    if (
      mutation.operation === "INSERT" ||
      (mutation.operation === "CONSOLIDATE" && mutation.old_content === null)
    ) {
      const existing = getMemoryById(ctx.sql, mutation.memory_id);
      if (existing) {
        rollbackBefore = {
          title: existing.title,
          content: existing.content,
          summary: existing.summary,
          importance: existing.importance
        };
      } else if (mutation.new_title !== null || mutation.new_content !== null) {
        rollbackBefore = {
          title: mutation.new_title,
          content: mutation.new_content,
          summary: mutation.new_summary,
          importance: mutation.new_importance
        };
      }

      // When rolling back a newly consolidated digest, reset its source episodic_logs to pending
      // and remove the orphaned consolidation_runs record so those events can be reconsolidated.
      if (mutation.operation === "CONSOLIDATE") {
        const runRows = ctx.sql
          .exec<Record<string, SqlStorageValue>>(
            "SELECT run_id, log_ids_json FROM consolidation_runs WHERE digest_memory_id = ?",
            mutation.memory_id
          )
          .toArray();
        for (const runRow of runRows) {
          const logIdsJson = String(runRow.log_ids_json ?? "[]");
          try {
            const parsed = JSON.parse(logIdsJson);
            if (Array.isArray(parsed) && parsed.length > 0) {
              ctx.sql.exec(
                "UPDATE episodic_logs SET consolidated = 0 WHERE log_id IN (SELECT value FROM json_each(?))",
                JSON.stringify(parsed)
              );
            }
          } catch {
            // Ignore malformed log_ids_json
          }
          ctx.sql.exec("DELETE FROM consolidation_runs WHERE run_id = ?", Number(runRow.run_id));
        }
      }

      retireMemoryLinkedEdges(ctx, mutation.memory_id);
      ctx.sql.exec(
        "UPDATE memories SET superseded_by = id WHERE superseded_by = ? AND id != ?",
        mutation.memory_id,
        mutation.memory_id
      );
      ctx.sql.exec("UPDATE memories SET superseded_by = NULL WHERE id = ?", mutation.memory_id);
      ctx.sql.exec("DELETE FROM memories WHERE id = ?", mutation.memory_id);

      vectorAction = "delete";
      rollbackAfter = null;
    } else if (mutation.operation === "UPDATE" || mutation.operation === "CONSOLIDATE") {
      const existing = getMemoryById(ctx.sql, mutation.memory_id);
      if (mutation.old_title === null && mutation.old_content === null) {
        throw new Error(
          `Mutation ${mutation.mutation_id} (${mutation.operation}) lacks prior snapshot data for rollback`
        );
      }

      const hasExtendedSnapshot =
        mutation.old_namespace !== null && mutation.old_namespace !== undefined;
      const restoredNamespace = mutation.old_namespace ?? existing?.namespace ?? mutation.namespace;
      const restoredMemoryType =
        mutation.old_memory_type ?? existing?.memory_type ?? mutation.memory_type;
      const restoredMetadataJson =
        mutation.old_metadata_json !== null && mutation.old_metadata_json !== undefined
          ? mutation.old_metadata_json
          : (existing?.metadata_json ?? "{}");
      const restoredSourceUri = hasExtendedSnapshot
        ? (mutation.old_source_uri ?? null)
        : (existing ? existing.source_uri : mutation.source_uri);
      const restoredTitle = mutation.old_title ?? existing?.title ?? "(untitled)";
      const restoredContent = mutation.old_content ?? existing?.content ?? "";
      const restoredSummary = mutation.old_summary;
      const restoredImportance =
        mutation.old_importance !== null
          ? mutation.old_importance
          : (existing?.importance ?? 0.5);
      const restoredSourceEventIdsJson =
        mutation.old_source_event_ids_json !== null &&
        mutation.old_source_event_ids_json !== undefined
          ? mutation.old_source_event_ids_json
          : (existing?.source_event_ids_json ?? "[]");
      const tokenCount = estimateTokens(
        [restoredTitle, restoredContent, restoredSummary ?? ""].filter(Boolean).join("\n")
      );

      if (existing) {
        rollbackBefore = {
          title: existing.title,
          content: existing.content,
          summary: existing.summary,
          importance: existing.importance,
          sourceEventIdsJson: existing.source_event_ids_json ?? "[]",
          namespace: existing.namespace,
          memoryType: existing.memory_type,
          metadataJson: existing.metadata_json,
          sourceUri: existing.source_uri
        };
        ctx.sql.exec(
          `UPDATE memories
           SET namespace = ?, memory_type = ?, title = ?, content = ?, summary = ?,
               source_uri = ?, metadata_json = ?, importance = ?, token_count = ?,
               source_event_ids_json = ?, superseded_by = NULL, updated_at = ?
           WHERE id = ?`,
          restoredNamespace,
          restoredMemoryType,
          restoredTitle,
          restoredContent,
          restoredSummary,
          restoredSourceUri,
          restoredMetadataJson,
          restoredImportance,
          tokenCount,
          restoredSourceEventIdsJson,
          now,
          mutation.memory_id
        );

        // Cascade namespace restoration to linked active KG edges, doc/file/symbol entities, and pending conflicts
        if (existing.namespace !== restoredNamespace) {
          const movedEdges = ctx.sql
            .exec<{ edge_id: string; source_entity: string }>(
              `SELECT edge_id, source_entity
               FROM edges
               WHERE evidence_memory_id = ? AND valid_until IS NULL AND namespace = ?`,
              mutation.memory_id,
              existing.namespace
            )
            .toArray();
          for (const e of movedEdges) {
            ctx.sql.exec(
              "UPDATE edges SET namespace = ? WHERE edge_id = ?",
              restoredNamespace,
              e.edge_id
            );
            if (/^(doc|file|symbol):/i.test(e.source_entity)) {
              ctx.sql.exec(
                "UPDATE entities SET namespace = ? WHERE entity_id = ? AND namespace = ?",
                restoredNamespace,
                e.source_entity,
                existing.namespace
              );
            }
          }

          ctx.sql.exec(
            `UPDATE memory_conflicts
             SET namespace = ?
             WHERE (existing_memory_id = ? OR new_memory_id = ?)
               AND status = 'pending'
               AND namespace = ?`,
            restoredNamespace,
            mutation.memory_id,
            mutation.memory_id,
            existing.namespace
          );
        }
      } else {
        ctx.sql.exec(
          `INSERT INTO memories (
             id, namespace, memory_type, title, content, summary, source_uri,
             token_count, importance, confidence, metadata_json, source_event_ids_json,
             created_at, updated_at, last_accessed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, ?, ?, ?, ?, ?)`,
          mutation.memory_id,
          restoredNamespace,
          restoredMemoryType,
          restoredTitle,
          restoredContent,
          restoredSummary,
          restoredSourceUri,
          tokenCount,
          restoredImportance,
          restoredMetadataJson,
          restoredSourceEventIdsJson,
          mutation.created_at,
          now,
          now
        );
      }

      rollbackAfter = {
        title: restoredTitle,
        content: restoredContent,
        summary: restoredSummary,
        importance: restoredImportance,
        sourceEventIdsJson: restoredSourceEventIdsJson,
        namespace: restoredNamespace,
        memoryType: restoredMemoryType,
        metadataJson: restoredMetadataJson,
        sourceUri: restoredSourceUri
      };
      vectorAction = "upsert";
      vectorPayload = {
        id: mutation.memory_id,
        text: [restoredTitle, restoredSummary ?? "", restoredContent].filter(Boolean).join("\n"),
        namespace: restoredNamespace,
        category: restoredMemoryType,
        importance: restoredImportance
      };
    } else if (mutation.operation === "DELETE") {
      const existing = getMemoryById(ctx.sql, mutation.memory_id);
      if (!existing) {
        throw new Error(
          `Cannot roll back hard_delete mutation ${mutation.mutation_id}: memory '${mutation.memory_id}' was permanently deleted (only soft_retire deletions are reversible via rollback)`
        );
      }

      const restoredTitle = mutation.old_title ?? existing.title;
      const restoredContent = mutation.old_content ?? existing.content;
      const restoredSummary =
        mutation.old_title !== null || mutation.old_content !== null
          ? mutation.old_summary
          : existing.summary;
      const restoredImportance =
        mutation.old_importance !== null
          ? mutation.old_importance
          : existing.importance;
      const restoredSourceEventIdsJson =
        mutation.old_source_event_ids_json !== null &&
        mutation.old_source_event_ids_json !== undefined
          ? mutation.old_source_event_ids_json
          : (existing.source_event_ids_json ?? "[]");
      const tokenCount = estimateTokens(
        [restoredTitle, restoredContent, restoredSummary ?? ""].filter(Boolean).join("\n")
      );

      rollbackBefore = {
        title: existing.title,
        content: existing.content,
        summary: existing.summary,
        importance: existing.importance,
        sourceEventIdsJson: existing.source_event_ids_json ?? "[]"
      };
      ctx.sql.exec(
        `UPDATE memories
         SET title = ?, content = ?, summary = ?, importance = ?, token_count = ?,
             source_event_ids_json = ?, superseded_by = NULL, updated_at = ?
         WHERE id = ?`,
        restoredTitle,
        restoredContent,
        restoredSummary,
        restoredImportance,
        tokenCount,
        restoredSourceEventIdsJson,
        now,
        mutation.memory_id
      );

      ctx.sql.exec(
        `UPDATE edges
         SET valid_until = NULL
         WHERE evidence_memory_id = ?
           AND valid_until IS NOT NULL
           AND valid_until >= ?`,
        mutation.memory_id,
        Math.max(0, mutation.created_at - 1)
      );

      rollbackAfter = {
        title: restoredTitle,
        content: restoredContent,
        summary: restoredSummary,
        importance: restoredImportance,
        sourceEventIdsJson: restoredSourceEventIdsJson
      };
      vectorAction = "upsert";
      vectorPayload = {
        id: mutation.memory_id,
        text: [restoredTitle, restoredSummary ?? "", restoredContent].filter(Boolean).join("\n"),
        namespace: mutation.namespace,
        category: mutation.memory_type,
        importance: restoredImportance
      };
    }

    ctx.sql.exec(
      "UPDATE memory_mutations SET rolled_back = 1 WHERE mutation_id = ?",
      mutation.mutation_id
    );

    const rollbackAuditId = logMutation(ctx.sql, {
      memoryId: mutation.memory_id,
      namespace: mutation.namespace,
      memoryType: mutation.memory_type,
      operation: "ROLLBACK",
      clientId,
      beforeData: rollbackBefore,
      afterData: rollbackAfter,
      sourceUri: mutation.source_uri,
      createdAt: now
    });

    return {
      rolledBackMutationId: mutation.mutation_id,
      rollbackAuditId,
      memoryId: mutation.memory_id,
      restoredOperation: mutation.operation,
      vectorAction,
      vectorPayload
    };
  });

  let vectorSynced = false;
  if (txResult.vectorAction === "delete") {
    if (ctx.env.VECTOR_INDEX) {
      try {
        await deleteMemoryEmbeddings(ctx, [txResult.memoryId]);
        vectorSynced = true;
      } catch {
        vectorSynced = false;
      }
    }
  } else if (txResult.vectorPayload && ctx.env.VECTOR_INDEX && ctx.env.AI) {
    try {
      await upsertMemoryEmbedding(ctx, txResult.vectorPayload);
      vectorSynced = true;
    } catch {
      vectorSynced = false;
    }
  }

  return {
    rolledBackMutationId: txResult.rolledBackMutationId,
    rollbackAuditId: txResult.rollbackAuditId,
    memoryId: txResult.memoryId,
    restoredOperation: txResult.restoredOperation,
    vectorSynced
  };
}
