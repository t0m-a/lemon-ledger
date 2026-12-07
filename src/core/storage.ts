import { inferNamespace, resolveClientId, type CompiledLedgerConfig } from "../config";
import { assertContentAllowed } from "../denylist";
import { SCHEMA_DDL } from "../schema";
import type {
  BulkRememberParams,
  BulkRememberResult,
  Env,
  ForgetMemoryParams,
  ForgetMemoryResult,
  LlmProvider,
  MemoryRecord,
  MemoryType,
  RememberFactParams,
  RememberFactResult
} from "../types";
import { retireMemoryLinkedEdges, upsertGraphTriplesSync } from "./graph";
import { serializeSourceEventIds } from "./event-log";

export interface CoreContext {
  sql: SqlStorage;
  storage?: DurableObjectStorage;
  env: Env;
  config: CompiledLedgerConfig;
  llm?: LlmProvider;
  beforePersist?: (texts: Array<string | undefined | null>) => void;
}

const VALID_MEMORY_TYPES = new Set<MemoryType>(["semantic", "procedural", "episodic_summary"]);

function clamp01(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(1, Math.max(0, value));
}

function sortJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : sortJsonValue(item)));
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = sortJsonValue(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

function mapMemoryRow(row: Record<string, SqlStorageValue>): MemoryRecord {
  return {
    id: String(row.id),
    namespace: String(row.namespace),
    memory_type: String(row.memory_type) as MemoryType,
    title: String(row.title),
    content: String(row.content),
    summary: row.summary !== null && row.summary !== undefined ? String(row.summary) : null,
    source_uri:
      row.source_uri !== null && row.source_uri !== undefined ? String(row.source_uri) : null,
    token_count: Number(row.token_count ?? 0),
    importance: Number(row.importance ?? 0.5),
    confidence: Number(row.confidence ?? 1.0),
    access_count: Number(row.access_count ?? 0),
    validated_count: Number(row.validated_count ?? 0),
    invalidated_count: Number(row.invalidated_count ?? 0),
    last_validated_at:
      row.last_validated_at !== null && row.last_validated_at !== undefined
        ? Number(row.last_validated_at)
        : null,
    superseded_by:
      row.superseded_by !== null && row.superseded_by !== undefined
        ? String(row.superseded_by)
        : null,
    metadata_json: String(row.metadata_json ?? "{}"),
    source_event_ids_json: String(row.source_event_ids_json ?? "[]"),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    last_accessed_at: Number(row.last_accessed_at ?? 0)
  };
}

export function runSyncTransaction<T>(ctx: CoreContext, fn: () => T): T {
  if (ctx.storage?.transactionSync) {
    return ctx.storage.transactionSync(fn);
  }
  return fn();
}

function hasColumn(sql: SqlStorage, tableName: string, columnName: string): boolean {
  const rows = sql
    .exec<Record<string, SqlStorageValue>>(`PRAGMA table_info(${tableName})`)
    .toArray();
  return rows.some((r) => String(r.name) === columnName);
}

export function initLedgerSchema(sql: SqlStorage): void {
  sql.exec(SCHEMA_DDL);

  // Idempotent v0.1.x schema upgrades for pre-existing Durable Object SQLite instances
  if (!hasColumn(sql, "memories", "source_event_ids_json")) {
    sql.exec("ALTER TABLE memories ADD COLUMN source_event_ids_json TEXT NOT NULL DEFAULT '[]'");
  }
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_memories_source_events ON memories(source_event_ids_json) WHERE source_event_ids_json != '[]'"
  );

  if (!hasColumn(sql, "decisions", "source_event_ids_json")) {
    sql.exec("ALTER TABLE decisions ADD COLUMN source_event_ids_json TEXT NOT NULL DEFAULT '[]'");
  }
  sql.exec(
    "CREATE INDEX IF NOT EXISTS idx_decisions_source_events ON decisions(source_event_ids_json) WHERE source_event_ids_json != '[]'"
  );

  if (!hasColumn(sql, "memory_mutations", "old_source_event_ids_json")) {
    sql.exec("ALTER TABLE memory_mutations ADD COLUMN old_source_event_ids_json TEXT");
  }
  if (!hasColumn(sql, "memory_mutations", "new_source_event_ids_json")) {
    sql.exec("ALTER TABLE memory_mutations ADD COLUMN new_source_event_ids_json TEXT");
  }
  if (!hasColumn(sql, "memory_mutations", "old_namespace")) {
    sql.exec("ALTER TABLE memory_mutations ADD COLUMN old_namespace TEXT");
  }
  if (!hasColumn(sql, "memory_mutations", "old_memory_type")) {
    sql.exec("ALTER TABLE memory_mutations ADD COLUMN old_memory_type TEXT");
  }
  if (!hasColumn(sql, "memory_mutations", "old_metadata_json")) {
    sql.exec("ALTER TABLE memory_mutations ADD COLUMN old_metadata_json TEXT");
  }
  if (!hasColumn(sql, "memory_mutations", "old_source_uri")) {
    sql.exec("ALTER TABLE memory_mutations ADD COLUMN old_source_uri TEXT");
  }

  // Idempotent backfill for episodic_logs_fts when upgrading an existing ledger with prior events
  sql.exec(
    `INSERT INTO episodic_logs_fts(rowid, log_id, session_id, client_id, event_type, payload)
     SELECT e.log_id, e.log_id, e.session_id, e.client_id, e.event_type, e.payload
     FROM episodic_logs e
     WHERE NOT EXISTS (SELECT 1 FROM episodic_logs_fts f WHERE f.rowid = e.log_id)`
  );
}

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function deterministicId(prefix: string, seed: string): Promise<string> {
  const hash = await sha256Hex(seed);
  const cleanPrefix = prefix.trim().replace(/_+$/, "") || "id";
  return `${cleanPrefix}_${hash.slice(0, 16)}`;
}

export function collectPolicyStrings(
  value: unknown,
  out: string[] = [],
  seen = new Set<object>()
): string[] {
  if (typeof value === "string") {
    if (value.length > 0) {
      out.push(value);
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) {
      return out;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        collectPolicyStrings(item, out, seen);
      }
      return out;
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.length > 0) {
        out.push(k);
      }
      collectPolicyStrings(v, out, seen);
    }
  }
  return out;
}

export function checkPolicy(
  ctx: CoreContext,
  texts: Array<string | undefined | null>
): void {
  if (ctx.beforePersist) {
    ctx.beforePersist(texts);
  } else if (ctx.env.CONTENT_DENYLIST_B64) {
    assertContentAllowed(texts, ctx.env.CONTENT_DENYLIST_B64);
  }
}

export function normalizeMetadata(meta?: Record<string, unknown>): string {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    return "{}";
  }
  return JSON.stringify(sortJsonValue(meta)) || "{}";
}

export function getMemoryById(sql: SqlStorage, id: string): MemoryRecord | null {
  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT id, namespace, memory_type, title, content, summary, source_uri,
              token_count, importance, confidence, access_count, validated_count,
              invalidated_count, last_validated_at, superseded_by, metadata_json,
              source_event_ids_json, created_at, updated_at, last_accessed_at
       FROM memories
       WHERE id = ?
       LIMIT 1`,
      id
    )
    .toArray();
  return rows.length > 0 ? mapMemoryRow(rows[0]) : null;
}

export async function upsertMemoryEmbedding(
  ctx: CoreContext,
  record: {
    id: string;
    text: string;
    namespace: string;
    category: string;
    importance: number;
  }
): Promise<void> {
  if (!ctx.env.AI) {
    throw new Error("AI binding is unavailable for embedding generation");
  }
  if (!ctx.env.VECTOR_INDEX) {
    throw new Error("VECTOR_INDEX binding is unavailable for embedding upsert");
  }

  const model = ctx.env.EMBEDDING_MODEL?.trim() || "@cf/baai/bge-m3";
  const aiRunner = ctx.env.AI as unknown as {
    run(modelName: string, input: Record<string, unknown>): Promise<unknown>;
  };
  const aiRes = await aiRunner.run(model, { text: [record.text] });
  const vector = (aiRes as { data?: number[][] } | null)?.data?.[0];

  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error(`Embedding model ${model} returned an empty vector`);
  }

  await ctx.env.VECTOR_INDEX.upsert([
    {
      id: record.id,
      values: vector,
      namespace: record.namespace,
      metadata: {
        namespace: record.namespace,
        category: record.category,
        importance: record.importance
      }
    }
  ]);
}

export async function deleteMemoryEmbeddings(ctx: CoreContext, ids: string[]): Promise<void> {
  if (!ctx.env.VECTOR_INDEX) {
    return;
  }
  const uniqueIds = Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    return;
  }

  const BATCH_SIZE = 1000;
  for (let i = 0; i < uniqueIds.length; i += BATCH_SIZE) {
    const batch = uniqueIds.slice(i, i + BATCH_SIZE);
    await ctx.env.VECTOR_INDEX.deleteByIds(batch);
  }
}

export async function rememberFact(
  ctx: CoreContext,
  params: RememberFactParams
): Promise<RememberFactResult> {
  const title = (params.title ?? "").trim();
  const content = (params.content ?? "").trim();
  if (!title || !content) {
    throw new Error("rememberFact requires non-empty title and content");
  }

  const summary = params.summary?.trim() || null;
  const sourceUri = params.sourceUri?.trim() || null;
  const explicitId = params.id?.trim() || null;
  const metadataJson = normalizeMetadata(params.metadata);
  const metadataTexts = params.metadata ? collectPolicyStrings(params.metadata) : [];
  const hasExplicitSourceEventIds = params.sourceEventIds !== undefined;
  const sourceEventIdsJson = serializeSourceEventIds(params.sourceEventIds);

  checkPolicy(ctx, [
    explicitId,
    title,
    content,
    summary,
    sourceUri,
    metadataJson !== "{}" ? metadataJson : null,
    ...metadataTexts,
    ...(params.triples ?? []).flatMap((t) => [
      t.subjectId,
      t.subjectName,
      t.relation,
      t.objectId,
      t.objectName
    ])
  ]);

  const namespace = inferNamespace(`${title}\n${content}`, ctx.config, params.namespace);
  const memoryType: MemoryType = params.memoryType ?? "semantic";
  if (!VALID_MEMORY_TYPES.has(memoryType)) {
    throw new Error(`Unsupported memoryType: ${String(params.memoryType)}`);
  }

  const importance = clamp01(params.importance, 0.5);
  const confidence = clamp01(params.confidence, 1.0);
  const tokenCount = estimateTokens([title, content, summary ?? ""].filter(Boolean).join("\n"));
  const clientId = resolveClientId(params.clientId, undefined, "mcp-client");
  const id =
    explicitId || (await deterministicId("mem", `${namespace}\n${memoryType}\n${title}`));

  const txResult = runSyncTransaction(ctx, () => {
    const existing = getMemoryById(ctx.sql, id);
    const now = Math.floor(Date.now() / 1000);
    const operation: "INSERT" | "UPDATE" = existing ? "UPDATE" : "INSERT";

    const persistedSourceEventIdsJson = existing
      ? hasExplicitSourceEventIds
        ? sourceEventIdsJson
        : (existing.source_event_ids_json ?? "[]")
      : sourceEventIdsJson;

    if (existing) {
      ctx.sql.exec(
        `UPDATE memories
         SET namespace = ?, memory_type = ?, title = ?, content = ?, summary = ?,
             source_uri = ?, token_count = ?, importance = ?, confidence = ?,
             superseded_by = NULL, metadata_json = ?, source_event_ids_json = ?,
             updated_at = ?, last_accessed_at = ?
         WHERE id = ?`,
        namespace,
        memoryType,
        title,
        content,
        summary,
        sourceUri,
        tokenCount,
        importance,
        confidence,
        metadataJson,
        persistedSourceEventIdsJson,
        now,
        now,
        id
      );
    } else {
      ctx.sql.exec(
        `INSERT INTO memories (
           id, namespace, memory_type, title, content, summary, source_uri,
           token_count, importance, confidence, metadata_json, source_event_ids_json,
           created_at, updated_at, last_accessed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        namespace,
        memoryType,
        title,
        content,
        summary,
        sourceUri,
        tokenCount,
        importance,
        confidence,
        metadataJson,
        persistedSourceEventIdsJson,
        now,
        now,
        now
      );
    }

    const mutationRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `INSERT INTO memory_mutations (
           memory_id, namespace, memory_type, operation, client_id,
           old_title, old_content, old_summary, old_importance, old_source_event_ids_json,
           old_namespace, old_memory_type, old_metadata_json, old_source_uri,
           new_title, new_content, new_summary, new_importance, new_source_event_ids_json,
           source_uri, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING mutation_id`,
        id,
        namespace,
        memoryType,
        operation,
        clientId,
        existing ? existing.title : null,
        existing ? existing.content : null,
        existing ? existing.summary : null,
        existing ? existing.importance : null,
        existing ? (existing.source_event_ids_json ?? "[]") : null,
        existing ? existing.namespace : null,
        existing ? existing.memory_type : null,
        existing ? existing.metadata_json : null,
        existing ? existing.source_uri : null,
        title,
        content,
        summary,
        importance,
        persistedSourceEventIdsJson,
        sourceUri,
        now
      )
      .toArray();

    const mutationId =
      mutationRows.length > 0 && mutationRows[0].mutation_id !== null
        ? Number(mutationRows[0].mutation_id)
        : null;

    let triplesStored = 0;
    if (params.triples && params.triples.length > 0) {
      const stored = upsertGraphTriplesSync(ctx.sql, ctx.config, params.triples, id, namespace);
      triplesStored = stored.length;
    }

    return { operation, mutationId, triplesStored };
  });

  let vectorIndexed = false;
  try {
    const embedText = [title, summary ?? "", content].filter(Boolean).join("\n");
    await upsertMemoryEmbedding(ctx, {
      id,
      text: embedText,
      namespace,
      category: memoryType,
      importance
    });
    vectorIndexed = true;
  } catch {
    vectorIndexed = false;
    // On UPDATE, purge any stale vector so semantic recall cannot serve old embeddings for updated text
    if (txResult.operation === "UPDATE") {
      try {
        await deleteMemoryEmbeddings(ctx, [id]);
      } catch {
        // Best-effort stale-vector eviction
      }
    }
  }

  return {
    id,
    namespace,
    operation: txResult.operation,
    tokenCount,
    vectorIndexed,
    triplesStored: txResult.triplesStored,
    mutationId: txResult.mutationId
  };
}

const MAX_BULK_REMEMBER_ITEMS = 100;

export async function bulkRemember(
  ctx: CoreContext,
  params: BulkRememberParams
): Promise<BulkRememberResult> {
  const items = Array.isArray(params.items) ? params.items : [];
  if (items.length > MAX_BULK_REMEMBER_ITEMS) {
    throw new Error(
      `bulkRemember supports at most ${MAX_BULK_REMEMBER_ITEMS} items per batch (received ${items.length})`
    );
  }
  const results: BulkRememberResult["results"] = [];
  let succeeded = 0;
  let failed = 0;

  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    try {
      const result = await rememberFact(ctx, {
        ...item,
        clientId: item.clientId?.trim() ? item.clientId : params.clientId
      });
      results.push({ index, ok: true, result });
      succeeded++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      results.push({ index, ok: false, error: message });
      failed++;
    }
  }

  return {
    total: items.length,
    succeeded,
    failed,
    results
  };
}

export async function forgetMemory(
  ctx: CoreContext,
  params: ForgetMemoryParams
): Promise<ForgetMemoryResult> {
  const memoryId = (params.memoryId ?? "").trim();
  const mode = params.mode === "hard_delete" ? "hard_delete" : "soft_retire";
  const retireLinked = params.retireLinkedEdges ?? true;
  const clientId = resolveClientId(params.clientId, undefined, "mcp-client");

  const txResult = runSyncTransaction(ctx, () => {
    if (!memoryId) {
      return {
        deleted: false,
        retiredEdges: 0,
        protectedEdgesSkipped: 0,
        mutationId: null as number | null
      };
    }

    const existing = getMemoryById(ctx.sql, memoryId);
    if (!existing) {
      return {
        deleted: false,
        retiredEdges: 0,
        protectedEdgesSkipped: 0,
        mutationId: null as number | null
      };
    }

    if (mode === "soft_retire" && existing.superseded_by !== null) {
      return {
        deleted: false,
        retiredEdges: 0,
        protectedEdgesSkipped: 0,
        mutationId: null as number | null
      };
    }

    let retiredEdges = 0;
    let protectedEdgesSkipped = 0;
    if (retireLinked) {
      const edgeResult = retireMemoryLinkedEdges(ctx, memoryId);
      retiredEdges = edgeResult.retiredEdges;
      protectedEdgesSkipped = edgeResult.protectedEdgesSkipped;
    }

    const now = Math.floor(Date.now() / 1000);

    if (mode === "soft_retire") {
      ctx.sql.exec(
        "UPDATE memories SET superseded_by = id, updated_at = ? WHERE id = ? AND superseded_by IS NULL",
        now,
        memoryId
      );
    } else {
      ctx.sql.exec(
        "UPDATE memories SET superseded_by = id WHERE superseded_by = ? AND id != ?",
        memoryId,
        memoryId
      );
      ctx.sql.exec("UPDATE memories SET superseded_by = NULL WHERE id = ?", memoryId);
      ctx.sql.exec("DELETE FROM memories WHERE id = ?", memoryId);
    }

    const mutationRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `INSERT INTO memory_mutations (
           memory_id, namespace, memory_type, operation, client_id,
           old_title, old_content, old_summary, old_importance, old_source_event_ids_json,
           new_title, new_content, new_summary, new_importance, new_source_event_ids_json,
           source_uri, created_at
         ) VALUES (?, ?, ?, 'DELETE', ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)
         RETURNING mutation_id`,
        memoryId,
        existing.namespace,
        existing.memory_type,
        clientId,
        existing.title,
        existing.content,
        existing.summary,
        existing.importance,
        existing.source_event_ids_json ?? "[]",
        existing.source_uri,
        now
      )
      .toArray();

    const mutationId =
      mutationRows.length > 0 && mutationRows[0].mutation_id !== null
        ? Number(mutationRows[0].mutation_id)
        : null;

    return {
      deleted: true,
      retiredEdges,
      protectedEdgesSkipped,
      mutationId
    };
  });

  let vectorDeleted = false;
  if (txResult.deleted && ctx.env.VECTOR_INDEX) {
    try {
      await deleteMemoryEmbeddings(ctx, [memoryId]);
      vectorDeleted = true;
    } catch {
      vectorDeleted = false;
    }
  }

  return {
    memoryId,
    mode,
    deleted: txResult.deleted,
    retiredEdges: txResult.retiredEdges,
    protectedEdgesSkipped: txResult.protectedEdgesSkipped,
    vectorDeleted,
    mutationId: txResult.mutationId
  };
}
