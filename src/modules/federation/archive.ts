/**
 * Tier-2 Archive Federation retrieval & 4-way RRF fusion helpers for Lemon Ledger v0.4.
 *
 * Queries optional Cloudflare D1 (ARCHIVE_DB) FTS5 and secondary Vectorize (ARCHIVE_VECTOR_INDEX)
 * channels concurrently alongside LemonLedgerDO, fusing archive hits into the shared RRF and
 * cross-encoder reranking pipeline with distinct `archive:` IDs and zero impact when unbound.
 */

import type { Env, MemoryType } from "../../types";
import { loadFederationConfig, sanitizeSqlIdentifier, type FederationConfig } from "./config";

/**
 * Derives a deterministic, <= 64-byte Vectorize vector ID (`av_` + 48 hex chars = 51 bytes)
 * from any arbitrary-length UTF-8 `docId`, guaranteeing compliance with Cloudflare Vectorize's
 * 64-byte vector ID limit.
 */
export async function deriveArchiveVectorId(docId: string): Promise<string> {
  const bytes = new TextEncoder().encode(docId);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `av_${hex.slice(0, 48)}`;
}

/**
 * Builds idempotent D1 SQLite DDL statements for the configured archive docs & FTS5 table names.
 */
export function buildArchiveD1SchemaStatements(
  docsTableRaw = "archive_docs",
  ftsTableRaw = "archive_fts"
): readonly string[] {
  const docsTable = sanitizeSqlIdentifier(docsTableRaw, "archive_docs");
  const ftsTable = sanitizeSqlIdentifier(ftsTableRaw, "archive_fts");
  return [
    `CREATE TABLE IF NOT EXISTS ${docsTable} (
    doc_id TEXT PRIMARY KEY,
    rel_path TEXT UNIQUE NOT NULL,
    namespace TEXT NOT NULL DEFAULT 'global',
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    summary TEXT,
    source_uri TEXT,
    source_type TEXT NOT NULL DEFAULT 'markdown',
    content_hash TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
    `CREATE INDEX IF NOT EXISTS idx_${docsTable}_namespace_updated
    ON ${docsTable} (namespace, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_${docsTable}_rel_path
    ON ${docsTable} (rel_path)`,
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${ftsTable} USING fts5(
    title,
    summary,
    content,
    rel_path,
    source_type,
    content='${docsTable}',
    content_rowid='rowid'
  )`,
    `CREATE TRIGGER IF NOT EXISTS ${docsTable}_ai AFTER INSERT ON ${docsTable} BEGIN
    INSERT INTO ${ftsTable}(rowid, title, summary, content, rel_path, source_type)
    VALUES (new.rowid, new.title, COALESCE(new.summary, ''), new.content, new.rel_path, new.source_type);
  END`,
    `CREATE TRIGGER IF NOT EXISTS ${docsTable}_ad AFTER DELETE ON ${docsTable} BEGIN
    INSERT INTO ${ftsTable}(${ftsTable}, rowid, title, summary, content, rel_path, source_type)
    VALUES ('delete', old.rowid, old.title, COALESCE(old.summary, ''), old.content, old.rel_path, old.source_type);
  END`,
    `CREATE TRIGGER IF NOT EXISTS ${docsTable}_au AFTER UPDATE ON ${docsTable} BEGIN
    INSERT INTO ${ftsTable}(${ftsTable}, rowid, title, summary, content, rel_path, source_type)
    VALUES ('delete', old.rowid, old.title, COALESCE(old.summary, ''), old.content, old.rel_path, old.source_type);
    INSERT INTO ${ftsTable}(rowid, title, summary, content, rel_path, source_type)
    VALUES (new.rowid, new.title, COALESCE(new.summary, ''), new.content, new.rel_path, new.source_type);
  END`
  ];
}

/**
 * Default clean-room D1 SQLite schema for Tier-2 Archive Federation (`archive_docs` + `archive_fts`).
 * Can be applied via `wrangler d1 execute` or `POST /federation/archive/init`.
 */
export const ARCHIVE_D1_SCHEMA_STATEMENTS: readonly string[] = buildArchiveD1SchemaStatements(
  "archive_docs",
  "archive_fts"
);

export interface ArchiveHit {
  compositeId: string;
  docId: string;
  relPath: string;
  namespace: string;
  memoryType: MemoryType;
  title: string;
  content: string;
  summary: string | null;
  sourceUri: string | null;
  tokenCount: number;
  importance: number;
  confidence: number;
  updatedAt: number;
  channel: "archive_fts" | "archive_vec";
  rank: number;
  vectorScore: number | null;
}

export interface ArchiveQueryParams {
  query: string;
  ftsQuery: string;
  namespace: string;
  primaryQueryVector?: number[] | null;
  primaryEmbeddingModel?: string;
}

export interface ArchiveQueryResult {
  ftsHits: ArchiveHit[];
  vecHits: ArchiveHit[];
  queriedFts: boolean;
  queriedVec: boolean;
}

export interface FusedArchiveCandidate {
  id: string;
  namespace: string;
  memoryType: MemoryType;
  title: string;
  content: string;
  summary: string | null;
  sourceUri: string | null;
  tokenCount: number;
  importance: number;
  confidence: number;
  updatedAt: number;
  archiveFtsRank: number | null;
  archiveVecRank: number | null;
  vectorScore: number | null;
  rrfScore: number;
}

const ARCHIVE_RRF_K = 60;

function estimateArchiveTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function normalizeEpochSeconds(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const asNum = Number(raw.trim());
    if (Number.isFinite(asNum)) {
      return asNum > 1e12 ? Math.floor(asNum / 1000) : Math.floor(asNum);
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }
  return Math.floor(Date.now() / 1000);
}

async function runArchiveAiEmbedding(
  ai: Ai,
  model: string,
  text: string
): Promise<number[] | null> {
  const runner = ai as unknown as {
    run(modelName: string, payload: Record<string, unknown>): Promise<{ data?: number[][] }>;
  };
  const res = await runner.run(model, { text: [text] });
  const vec = res?.data?.[0];
  return Array.isArray(vec) && vec.length > 0 ? vec : null;
}

async function queryArchiveFts(
  db: D1Database,
  config: FederationConfig,
  ftsQuery: string,
  namespace: string
): Promise<ArchiveHit[]> {
  if (!ftsQuery.trim()) {
    return [];
  }

  const docsTable = config.archiveDocsTable;
  const ftsTable = config.archiveFtsTable;

  const stmt = db
    .prepare(
      `SELECT d.doc_id, d.rel_path, d.namespace, d.title,
              substr(d.content, 1, ?) AS snippet,
              d.summary, d.source_uri, d.source_type, d.updated_at,
              (-1.0 * bm25(${ftsTable}, 10.0, 5.0, 1.0, 4.0, 2.0)) AS bm25_score
       FROM ${ftsTable}
       JOIN ${docsTable} d ON d.rowid = ${ftsTable}.rowid
       WHERE ${ftsTable} MATCH ?
         AND (? = 'global' OR d.namespace = ? OR d.namespace = 'global')
       ORDER BY bm25_score DESC, d.updated_at DESC
       LIMIT ?`
    )
    .bind(
      config.archiveSnippetChars,
      ftsQuery,
      namespace,
      namespace,
      config.archiveMaxCandidates
    );

  const res = await stmt.all<Record<string, unknown>>();
  const rows = Array.isArray(res?.results) ? res.results : [];

  return rows.map((row, index) => {
    const docId = String(row.doc_id ?? row.rel_path ?? `fts-${index + 1}`);
    const relPath = String(row.rel_path ?? docId);
    const title = String(row.title ?? relPath);
    const content = String(row.snippet ?? "");
    const summary =
      row.summary !== null && row.summary !== undefined ? String(row.summary) : null;
    const sourceUri =
      row.source_uri !== null && row.source_uri !== undefined
        ? String(row.source_uri)
        : `archive://${relPath}`;

    return {
      compositeId: `archive:${docId}`,
      docId,
      relPath,
      namespace: String(row.namespace ?? "global"),
      memoryType: "semantic" as MemoryType,
      title,
      content,
      summary,
      sourceUri,
      tokenCount: estimateArchiveTokens(`${title}\n${summary ?? ""}\n${content}`),
      importance: config.archiveDefaultImportance,
      confidence: config.archiveDefaultConfidence,
      updatedAt: normalizeEpochSeconds(row.updated_at),
      channel: "archive_fts" as const,
      rank: index + 1,
      vectorScore: null
    };
  });
}

async function hydrateArchiveDocsByIds(
  db: D1Database,
  config: FederationConfig,
  docIds: string[],
  namespace: string
): Promise<Map<string, Record<string, unknown>>> {
  const hydrated = new Map<string, Record<string, unknown>>();
  if (docIds.length === 0) {
    return hydrated;
  }

  const docsTable = config.archiveDocsTable;
  // Use json_each(?) so every hydration query uses exactly 5 bound parameters regardless of
  // batch size (staying well below Cloudflare D1's 100-parameter hard limit).
  const BATCH_SIZE = 200;

  for (let i = 0; i < docIds.length; i += BATCH_SIZE) {
    const batch = docIds.slice(i, i + BATCH_SIZE);
    const batchJson = JSON.stringify(batch);
    const stmt = db
      .prepare(
        `SELECT doc_id, rel_path, namespace, title,
                substr(content, 1, ?) AS snippet,
                summary, source_uri, updated_at
         FROM ${docsTable}
         WHERE (
           doc_id IN (SELECT value FROM json_each(?))
           OR rel_path IN (SELECT value FROM json_each(?))
         )
           AND (? = 'global' OR namespace = ? OR namespace = 'global')`
      )
      .bind(config.archiveSnippetChars, batchJson, batchJson, namespace, namespace);

    const res = await stmt.all<Record<string, unknown>>();
    for (const row of res?.results ?? []) {
      const docId = String(row.doc_id ?? "");
      const relPath = String(row.rel_path ?? "");
      if (docId) hydrated.set(docId, row);
      if (relPath) hydrated.set(relPath, row);
    }
  }

  return hydrated;
}

async function queryArchiveVector(
  env: Env,
  config: FederationConfig,
  params: ArchiveQueryParams
): Promise<ArchiveHit[]> {
  const trimmedQuery = params.query.trim();
  if (!trimmedQuery || !env.ARCHIVE_VECTOR_INDEX || !env.AI) {
    return [];
  }

  let queryVec: number[] | null = null;
  if (
    Array.isArray(params.primaryQueryVector) &&
    params.primaryQueryVector.length > 0 &&
    params.primaryEmbeddingModel === config.archiveEmbeddingModel
  ) {
    queryVec = params.primaryQueryVector;
  } else {
    queryVec = await runArchiveAiEmbedding(env.AI, config.archiveEmbeddingModel, trimmedQuery);
  }

  if (!queryVec || queryVec.length === 0) {
    return [];
  }

  const topK = Math.min(50, config.archiveMaxCandidates);
  let matches: VectorizeMatch[] = [];
  if (params.namespace === "global") {
    const vecRes = await env.ARCHIVE_VECTOR_INDEX.query(queryVec, {
      topK,
      returnMetadata: "all"
    });
    matches = vecRes?.matches ?? [];
  } else {
    const [nsRes, globalRes] = await Promise.all([
      env.ARCHIVE_VECTOR_INDEX.query(queryVec, {
        topK,
        namespace: params.namespace,
        returnMetadata: "all"
      }),
      env.ARCHIVE_VECTOR_INDEX.query(queryVec, {
        topK,
        namespace: "global",
        returnMetadata: "all"
      })
    ]);
    const merged = new Map<string, VectorizeMatch>();
    for (const m of [...(nsRes?.matches ?? []), ...(globalRes?.matches ?? [])]) {
      const prev = merged.get(m.id);
      if (!prev || Number(m.score ?? 0) > Number(prev.score ?? 0)) {
        merged.set(m.id, m);
      }
    }
    matches = Array.from(merged.values())
      .sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))
      .slice(0, topK);
  }
  if (matches.length === 0) {
    return [];
  }

  const lookupKeys: string[] = [];
  for (const m of matches) {
    lookupKeys.push(m.id);
    const meta = (m.metadata ?? {}) as Record<string, unknown>;
    if (typeof meta.doc_id === "string" && meta.doc_id) lookupKeys.push(meta.doc_id);
    if (typeof meta.rel_path === "string" && meta.rel_path) lookupKeys.push(meta.rel_path);
  }

  let hydratedMap = new Map<string, Record<string, unknown>>();
  if (config.archiveDbEnabled && env.ARCHIVE_DB) {
    try {
      hydratedMap = await hydrateArchiveDocsByIds(
        env.ARCHIVE_DB,
        config,
        Array.from(new Set(lookupKeys)),
        params.namespace
      );
    } catch {
      hydratedMap = new Map();
    }
  }

  const hits: ArchiveHit[] = [];
  let rank = 0;

  for (const m of matches) {
    const meta = (m.metadata ?? {}) as Record<string, unknown>;
    const metaDocId = typeof meta.doc_id === "string" && meta.doc_id ? meta.doc_id : m.id;
    const metaRelPath =
      typeof meta.rel_path === "string" && meta.rel_path ? meta.rel_path : metaDocId;
    const hydrated =
      hydratedMap.get(metaDocId) ?? hydratedMap.get(metaRelPath) ?? hydratedMap.get(m.id);

    const rawNamespace =
      hydrated?.namespace !== null && hydrated?.namespace !== undefined
        ? String(hydrated.namespace).trim()
        : typeof meta.namespace === "string" && meta.namespace.trim()
          ? meta.namespace.trim()
          : "";

    // Never default a missing namespace to 'global' on scoped queries (prevents cross-namespace leaks)
    if (params.namespace !== "global") {
      if (!rawNamespace || (rawNamespace !== params.namespace && rawNamespace !== "global")) {
        continue;
      }
    }
    const hitNamespace = rawNamespace || "global";

    const docId = String(hydrated?.doc_id ?? metaDocId);
    const relPath = String(hydrated?.rel_path ?? metaRelPath);
    const title = String(hydrated?.title ?? meta.title ?? relPath);
    const rawContent = String(
      hydrated?.snippet ?? meta.content ?? meta.snippet ?? meta.summary ?? title
    );
    const content = rawContent.slice(0, config.archiveSnippetChars);
    const summaryVal = hydrated?.summary ?? meta.summary;
    const summary =
      summaryVal !== null && summaryVal !== undefined ? String(summaryVal) : null;
    const sourceUriVal = hydrated?.source_uri ?? meta.source_uri;
    const sourceUri =
      sourceUriVal !== null && sourceUriVal !== undefined
        ? String(sourceUriVal)
        : `archive://${relPath}`;

    rank++;
    hits.push({
      compositeId: `archive:${docId}`,
      docId,
      relPath,
      namespace: hitNamespace,
      memoryType: "semantic",
      title,
      content,
      summary,
      sourceUri,
      tokenCount: estimateArchiveTokens(`${title}\n${summary ?? ""}\n${content}`),
      importance: config.archiveDefaultImportance,
      confidence: config.archiveDefaultConfidence,
      updatedAt: normalizeEpochSeconds(hydrated?.updated_at ?? meta.updated_at),
      channel: "archive_vec",
      rank,
      vectorScore: Number(m.score ?? 0)
    });
  }

  return hits;
}

/**
 * Concurrently queries optional D1 FTS5 and secondary Vectorize Tier-2 archive channels.
 * Never throws: errors in optional archive bindings degrade gracefully to empty arrays.
 */
export async function queryFederatedArchive(
  env: Env,
  params: ArchiveQueryParams
): Promise<ArchiveQueryResult> {
  const config = loadFederationConfig(env);
  if (!config.enabled || (!config.archiveDbEnabled && !config.archiveVectorEnabled)) {
    return {
      ftsHits: [],
      vecHits: [],
      queriedFts: false,
      queriedVec: false
    };
  }

  const ftsPromise =
    config.archiveDbEnabled && env.ARCHIVE_DB && params.ftsQuery.trim()
      ? queryArchiveFts(env.ARCHIVE_DB, config, params.ftsQuery, params.namespace).catch(() => [])
      : Promise.resolve<ArchiveHit[]>([]);

  const vecPromise =
    config.archiveVectorEnabled && env.ARCHIVE_VECTOR_INDEX && env.AI && params.query.trim()
      ? queryArchiveVector(env, config, params).catch(() => [])
      : Promise.resolve<ArchiveHit[]>([]);

  const [ftsHits, vecHits] = await Promise.all([ftsPromise, vecPromise]);

  return {
    ftsHits,
    vecHits,
    queriedFts: config.archiveDbEnabled && Boolean(params.ftsQuery.trim()),
    queriedVec: config.archiveVectorEnabled && Boolean(params.query.trim())
  };
}

/**
 * Deduplicates and computes weighted RRF scores across archive FTS5 and archive Vectorize hits.
 * Uses `archive:<docId>` composite IDs so archive hits never collide with primary DO memories.
 */
export function fuseArchiveHits(
  ftsHits: readonly ArchiveHit[],
  vecHits: readonly ArchiveHit[],
  config: FederationConfig
): FusedArchiveCandidate[] {
  const byId = new Map<string, FusedArchiveCandidate>();

  for (const hit of ftsHits) {
    const contribution = config.archiveWeightFts / (ARCHIVE_RRF_K + hit.rank);
    const existing = byId.get(hit.compositeId);
    if (!existing) {
      byId.set(hit.compositeId, {
        id: hit.compositeId,
        namespace: hit.namespace,
        memoryType: hit.memoryType,
        title: hit.title,
        content: hit.content,
        summary: hit.summary,
        sourceUri: hit.sourceUri,
        tokenCount: hit.tokenCount,
        importance: hit.importance,
        confidence: hit.confidence,
        updatedAt: hit.updatedAt,
        archiveFtsRank: hit.rank,
        archiveVecRank: null,
        vectorScore: null,
        rrfScore: contribution
      });
    } else if (existing.archiveFtsRank === null) {
      existing.archiveFtsRank = hit.rank;
      existing.rrfScore += contribution;
    }
  }

  for (const hit of vecHits) {
    const contribution = config.archiveWeightVec / (ARCHIVE_RRF_K + hit.rank);
    const existing = byId.get(hit.compositeId);
    if (!existing) {
      byId.set(hit.compositeId, {
        id: hit.compositeId,
        namespace: hit.namespace,
        memoryType: hit.memoryType,
        title: hit.title,
        content: hit.content,
        summary: hit.summary,
        sourceUri: hit.sourceUri,
        tokenCount: hit.tokenCount,
        importance: hit.importance,
        confidence: hit.confidence,
        updatedAt: hit.updatedAt,
        archiveFtsRank: null,
        archiveVecRank: hit.rank,
        vectorScore: hit.vectorScore,
        rrfScore: contribution
      });
    } else if (existing.archiveVecRank === null) {
      existing.archiveVecRank = hit.rank;
      existing.vectorScore = hit.vectorScore;
      existing.rrfScore += contribution;
    }
  }

  return Array.from(byId.values());
}

/**
 * Idempotently initializes the Tier-2 D1 archive schema for the configured docs/FTS table names.
 */
export async function initArchiveD1Schema(
  db: D1Database,
  config?: Pick<FederationConfig, "archiveDocsTable" | "archiveFtsTable">
): Promise<{ statementsExecuted: number; docsTable: string; ftsTable: string }> {
  const docsTable = sanitizeSqlIdentifier(config?.archiveDocsTable, "archive_docs");
  const ftsTable = sanitizeSqlIdentifier(config?.archiveFtsTable, "archive_fts");
  const statements = buildArchiveD1SchemaStatements(docsTable, ftsTable);
  for (const ddl of statements) {
    await db.prepare(ddl).run();
  }
  return { statementsExecuted: statements.length, docsTable, ftsTable };
}
