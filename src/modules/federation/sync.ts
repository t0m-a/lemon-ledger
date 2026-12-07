/**
 * Cloud-to-LAN federation sync ingestion & status inspection for Lemon Ledger v0.4.
 *
 * Accepts incremental batches from local Markdown vaults, Git repositories, or local
 * vector stores (such as Qdrant) over HTTPS / Zero-Trust tunnels, enforces CONTENT_DENYLIST_B64,
 * normalizes namespaces consistently across DO and D1, derives <= 64-byte Vectorize IDs,
 * and routes items to LemonLedgerDO (`ledger`), Tier-2 D1/Vectorize (`archive`), or `both`.
 */

import { inferNamespace, loadLedgerConfig } from "../../config";
import { assertContentAllowed } from "../../denylist";
import type {
  Env,
  GraphTripleInput,
  LedgerServiceContract,
  MemoryType,
  RememberFactParams
} from "../../types";
import { deriveArchiveVectorId } from "./archive";
import { loadFederationConfig } from "./config";

export type FederationSyncTarget = "ledger" | "archive" | "both";

export interface FederationSyncItem {
  id?: string;
  relPath?: string;
  namespace?: string;
  memoryType?: MemoryType;
  title: string;
  content: string;
  summary?: string;
  sourceUri?: string;
  sourceType?: string;
  contentHash?: string;
  importance?: number;
  confidence?: number;
  metadata?: Record<string, unknown>;
  triples?: GraphTripleInput[];
}

export interface FederationSyncRequest {
  source?: string;
  target?: FederationSyncTarget;
  namespace?: string;
  items?: FederationSyncItem[];
  removedIds?: string[];
  clientId?: string;
}

export interface FederationSyncResult {
  ok: boolean;
  source: string;
  target: FederationSyncTarget;
  received: number;
  ledgerSynced: number;
  ledgerFailed: number;
  archiveSynced: number;
  archiveVectorsSynced: number;
  removedLedger: number;
  removedArchive: number;
  failedIds: string[];
  errors: Array<{ index?: number; id?: string; error: string }>;
}

export interface FederationStatusResult {
  enabled: boolean;
  archiveDbEnabled: boolean;
  archiveVectorEnabled: boolean;
  pushEndpointEnabled: boolean;
  archiveEmbeddingModel: string;
  archiveDocsTable: string;
  archiveFtsTable: string;
  archiveDocCount: number | null;
  syncMaxBatchSize: number;
}

function collectNestedPolicyStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNestedPolicyStrings(item, out, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.trim()) out.push(k);
      collectNestedPolicyStrings(v, out, depth + 1);
    }
  }
}

export function deriveSyncId(source: string, item: FederationSyncItem, index: number): string {
  if (item.id && item.id.trim()) {
    return item.id.trim();
  }
  const base = (item.relPath || item.sourceUri || item.title || `item-${index}`)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 96);
  const srcPrefix = source
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 24);
  return `${srcPrefix || "lan"}:${base || `item-${index}`}`;
}

async function runArchiveEmbedBatch(
  ai: Ai,
  model: string,
  texts: string[]
): Promise<number[][] | null> {
  if (texts.length === 0) return [];
  const runner = ai as unknown as {
    run(modelName: string, payload: Record<string, unknown>): Promise<{ data?: number[][] }>;
  };
  const res = await runner.run(model, { text: texts });
  return Array.isArray(res?.data) ? res.data : null;
}

export async function getFederationStatus(env: Env): Promise<FederationStatusResult> {
  const config = loadFederationConfig(env);
  let archiveDocCount: number | null = null;

  if (config.archiveDbEnabled && env.ARCHIVE_DB) {
    try {
      const row = await env.ARCHIVE_DB.prepare(
        `SELECT COUNT(*) AS c FROM ${config.archiveDocsTable}`
      ).first<{ c?: number }>();
      archiveDocCount = Number(row?.c ?? 0);
    } catch {
      archiveDocCount = null;
    }
  }

  return {
    enabled: config.enabled,
    archiveDbEnabled: config.archiveDbEnabled,
    archiveVectorEnabled: config.archiveVectorEnabled,
    pushEndpointEnabled: config.pushEndpointEnabled,
    archiveEmbeddingModel: config.archiveEmbeddingModel,
    archiveDocsTable: config.archiveDocsTable,
    archiveFtsTable: config.archiveFtsTable,
    archiveDocCount,
    syncMaxBatchSize: config.syncMaxBatchSize
  };
}

export async function syncLocalBatchToLedger(
  stub: LedgerServiceContract,
  env: Env,
  payload: FederationSyncRequest,
  clientId: string
): Promise<FederationSyncResult> {
  const config = loadFederationConfig(env);
  const ledgerConfig = loadLedgerConfig(env);
  const source = payload.source?.trim() || "local-sync";
  const requestedTarget: FederationSyncTarget =
    payload.target === "archive" || payload.target === "both" || payload.target === "ledger"
      ? payload.target
      : "ledger";

  const items = Array.isArray(payload.items) ? payload.items : [];
  const rawRemovedIds = Array.isArray(payload.removedIds)
    ? payload.removedIds
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean)
    : [];

  if (items.length > config.syncMaxBatchSize) {
    throw new Error(
      `Federation sync batch exceeds max size (${items.length} > ${config.syncMaxBatchSize}).`
    );
  }
  if (rawRemovedIds.length > config.syncMaxBatchSize) {
    throw new Error(
      `Federation sync removedIds exceeds max batch size (${rawRemovedIds.length} > ${config.syncMaxBatchSize}).`
    );
  }
  const removedIds = Array.from(new Set(rawRemovedIds));

  if ((requestedTarget === "archive" || requestedTarget === "both") && !config.archiveDbEnabled) {
    throw new Error(
      "Federation target includes 'archive', but ARCHIVE_DB (D1) is not bound or federation is disabled."
    );
  }

  const defaultNs = payload.namespace?.trim() || config.syncDefaultNamespace || undefined;

  // Enforce content policy across ALL incoming fields (including metadata, triples, source,
  // sourceType, id, namespace, and joined title+content) before mutating DO or D1.
  const denylistTexts: string[] = [source];
  if (payload.namespace?.trim()) denylistTexts.push(payload.namespace.trim());
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item.title !== "string" || !item.title.trim()) {
      throw new Error(`Item at index ${i} is missing a non-empty 'title'.`);
    }
    if (typeof item.content !== "string" || !item.content.trim()) {
      throw new Error(`Item at index ${i} is missing a non-empty 'content'.`);
    }
    denylistTexts.push(item.title, item.content, `${item.title}\n${item.content}`);
    if (item.id) denylistTexts.push(item.id);
    if (item.namespace) denylistTexts.push(item.namespace);
    if (item.summary) denylistTexts.push(item.summary);
    if (item.sourceUri) denylistTexts.push(item.sourceUri);
    if (item.relPath) denylistTexts.push(item.relPath);
    if (item.sourceType) denylistTexts.push(item.sourceType);
    if (item.metadata) collectNestedPolicyStrings(item.metadata, denylistTexts);
    if (Array.isArray(item.triples)) {
      for (const t of item.triples) {
        if (t.subjectId) denylistTexts.push(t.subjectId);
        if (t.subjectName) denylistTexts.push(t.subjectName);
        if (t.relation) denylistTexts.push(t.relation);
        if (t.objectId) denylistTexts.push(t.objectId);
        if (t.objectName) denylistTexts.push(t.objectName);
      }
    }
  }
  assertContentAllowed(denylistTexts, env.CONTENT_DENYLIST_B64);

  const effectiveClientId = payload.clientId?.trim() || clientId || "lan-sync-daemon";
  const errors: Array<{ index?: number; id?: string; error: string }> = [];
  const failedIdSet = new Set<string>();

  // Precompute normalized docId & namespace once so DO and D1/Vectorize stay 100% consistent (F6)
  const normalizedItems = items.map((item, index) => {
    const docId = deriveSyncId(source, item, index);
    const explicitNs = item.namespace?.trim() || defaultNs;
    const ns = inferNamespace(`${item.title}\n${item.content}`, ledgerConfig, explicitNs);
    return { item, index, docId, ns };
  });

  let ledgerSynced = 0;
  let ledgerFailed = 0;
  let archiveSynced = 0;
  let archiveVectorsSynced = 0;
  let removedLedger = 0;
  let removedArchive = 0;

  // 1. Sync to primary LemonLedgerDO (L1 semantic/procedural memory + KG)
  if ((requestedTarget === "ledger" || requestedTarget === "both") && normalizedItems.length > 0) {
    const rememberItems: RememberFactParams[] = normalizedItems.map(({ item, docId, ns }) => ({
      id: docId,
      namespace: ns,
      memoryType: item.memoryType ?? "semantic",
      title: item.title.trim(),
      content: item.content,
      summary: item.summary,
      sourceUri: item.sourceUri || (item.relPath ? `lan://${source}/${item.relPath}` : undefined),
      importance: item.importance ?? 0.65,
      confidence: item.confidence ?? 0.95,
      metadata: {
        ...(item.metadata ?? {}),
        federationSource: source,
        ...(item.relPath ? { relPath: item.relPath } : {}),
        ...(item.contentHash ? { contentHash: item.contentHash } : {})
      },
      triples: item.triples,
      clientId: effectiveClientId
    }));

    const bulkRes = await stub.bulkRemember({
      items: rememberItems,
      clientId: effectiveClientId
    });
    ledgerSynced = bulkRes.succeeded;
    ledgerFailed = bulkRes.failed;
    for (const r of bulkRes.results) {
      if (!r.ok) {
        const failedDocId = normalizedItems[r.index]?.docId;
        if (failedDocId) failedIdSet.add(failedDocId);
        errors.push({ index: r.index, id: failedDocId, error: r.error });
      }
    }
  }

  // 2. Sync to Tier-2 D1 archive (+ optional secondary Vectorize index)
  if (
    (requestedTarget === "archive" || requestedTarget === "both") &&
    normalizedItems.length > 0 &&
    config.archiveDbEnabled &&
    env.ARCHIVE_DB
  ) {
    const nowSec = Math.floor(Date.now() / 1000);
    const docsTable = config.archiveDocsTable;
    const staleVectorIdsToDelete: string[] = [];
    const vectorUpsertQueue: Array<{
      vectorId: string;
      docId: string;
      namespace: string;
      text: string;
      metadata: Record<string, string | number>;
    }> = [];

    const preparedEntries: Array<{
      index: number;
      docId: string;
      relPath: string;
      ns: string;
      sourceUri: string;
      item: FederationSyncItem;
      statements: D1PreparedStatement[];
    }> = [];

    for (const { item, index, docId, ns } of normalizedItems) {
      const relPath = item.relPath?.trim() || docId;
      const sourceUri = item.sourceUri?.trim() || `archive://${relPath}`;
      const sourceType = item.sourceType?.trim() || source;
      const metadataJson = JSON.stringify({
        ...(item.metadata ?? {}),
        federationSource: source
      });

      // F5: If another doc_id already owns this unique rel_path, record its vector ID for cleanup
      // and delete the conflicting row atomically before upserting.
      try {
        const existingByPath = await env.ARCHIVE_DB.prepare(
          `SELECT doc_id FROM ${docsTable} WHERE rel_path = ? AND doc_id != ?`
        )
          .bind(relPath, docId)
          .first<{ doc_id?: string }>();
        if (existingByPath?.doc_id) {
          staleVectorIdsToDelete.push(await deriveArchiveVectorId(String(existingByPath.doc_id)));
        }
      } catch {
        // Non-fatal pre-check; the DELETE statement below will still guard uniqueness
      }

      const deleteConflictStmt = env.ARCHIVE_DB.prepare(
        `DELETE FROM ${docsTable} WHERE rel_path = ? AND doc_id != ?`
      ).bind(relPath, docId);

      const upsertStmt = env.ARCHIVE_DB.prepare(
        `INSERT INTO ${docsTable} (
           doc_id, rel_path, namespace, title, content, summary,
           source_uri, source_type, content_hash, metadata_json,
           updated_at, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id) DO UPDATE SET
           rel_path = excluded.rel_path,
           namespace = excluded.namespace,
           title = excluded.title,
           content = excluded.content,
           summary = excluded.summary,
           source_uri = excluded.source_uri,
           source_type = excluded.source_type,
           content_hash = excluded.content_hash,
           metadata_json = excluded.metadata_json,
           updated_at = excluded.updated_at`
      ).bind(
        docId,
        relPath,
        ns,
        item.title.trim(),
        item.content,
        item.summary ?? null,
        sourceUri,
        sourceType,
        item.contentHash ?? null,
        metadataJson,
        nowSec,
        nowSec
      );

      preparedEntries.push({
        index,
        docId,
        relPath,
        ns,
        sourceUri,
        item,
        statements: [deleteConflictStmt, upsertStmt]
      });
    }

    // F14: Prefer D1 `batch()` when available for single-round-trip atomicity; fallback to per-item execution.
    const canBatch = typeof (env.ARCHIVE_DB as { batch?: unknown }).batch === "function";
    if (canBatch) {
      try {
        const allStmts = preparedEntries.flatMap((e) => e.statements);
        await env.ARCHIVE_DB.batch(allStmts);
        archiveSynced = preparedEntries.length;
        for (const entry of preparedEntries) {
          if (config.archiveVectorEnabled && env.ARCHIVE_VECTOR_INDEX && env.AI) {
            vectorUpsertQueue.push({
              vectorId: await deriveArchiveVectorId(entry.docId),
              docId: entry.docId,
              namespace: entry.ns,
              text: [entry.item.title.trim(), entry.item.summary ?? "", entry.item.content]
                .filter(Boolean)
                .join("\n")
                .slice(0, 4000),
              metadata: {
                doc_id: entry.docId,
                rel_path: entry.relPath,
                namespace: entry.ns,
                title: entry.item.title.trim().slice(0, 200),
                source_uri: entry.sourceUri.slice(0, 256),
                updated_at: nowSec
              }
            });
          }
        }
      } catch {
        // Fall back to per-item execution so one bad row doesn't obscure per-item diagnostics
        for (const entry of preparedEntries) {
          try {
            for (const stmt of entry.statements) {
              await stmt.run();
            }
            archiveSynced++;
            if (config.archiveVectorEnabled && env.ARCHIVE_VECTOR_INDEX && env.AI) {
              vectorUpsertQueue.push({
                vectorId: await deriveArchiveVectorId(entry.docId),
                docId: entry.docId,
                namespace: entry.ns,
                text: [entry.item.title.trim(), entry.item.summary ?? "", entry.item.content]
                  .filter(Boolean)
                  .join("\n")
                  .slice(0, 4000),
                metadata: {
                  doc_id: entry.docId,
                  rel_path: entry.relPath,
                  namespace: entry.ns,
                  title: entry.item.title.trim().slice(0, 200),
                  source_uri: entry.sourceUri.slice(0, 256),
                  updated_at: nowSec
                }
              });
            }
          } catch (err) {
            failedIdSet.add(entry.docId);
            errors.push({
              index: entry.index,
              id: entry.docId,
              error: err instanceof Error ? err.message : String(err)
            });
          }
        }
      }
    } else {
      for (const entry of preparedEntries) {
        try {
          for (const stmt of entry.statements) {
            await stmt.run();
          }
          archiveSynced++;
          if (config.archiveVectorEnabled && env.ARCHIVE_VECTOR_INDEX && env.AI) {
            vectorUpsertQueue.push({
              vectorId: await deriveArchiveVectorId(entry.docId),
              docId: entry.docId,
              namespace: entry.ns,
              text: [entry.item.title.trim(), entry.item.summary ?? "", entry.item.content]
                .filter(Boolean)
                .join("\n")
                .slice(0, 4000),
              metadata: {
                doc_id: entry.docId,
                rel_path: entry.relPath,
                namespace: entry.ns,
                title: entry.item.title.trim().slice(0, 200),
                source_uri: entry.sourceUri.slice(0, 256),
                updated_at: nowSec
              }
            });
          }
        } catch (err) {
          failedIdSet.add(entry.docId);
          errors.push({
            index: entry.index,
            id: entry.docId,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }

    if (
      staleVectorIdsToDelete.length > 0 &&
      config.archiveVectorEnabled &&
      env.ARCHIVE_VECTOR_INDEX
    ) {
      try {
        await env.ARCHIVE_VECTOR_INDEX.deleteByIds(Array.from(new Set(staleVectorIdsToDelete)));
      } catch (err) {
        errors.push({
          error: `Stale archive vector cleanup failed: ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }

    if (
      vectorUpsertQueue.length > 0 &&
      config.archiveVectorEnabled &&
      env.ARCHIVE_VECTOR_INDEX &&
      env.AI
    ) {
      try {
        const embeddings = await runArchiveEmbedBatch(
          env.AI,
          config.archiveEmbeddingModel,
          vectorUpsertQueue.map((entry) => entry.text)
        );
        // F13: Explicitly report null/short/empty embedding responses instead of silently skipping
        if (!embeddings || embeddings.length !== vectorUpsertQueue.length) {
          for (const entry of vectorUpsertQueue) {
            failedIdSet.add(entry.docId);
          }
          errors.push({
            error: `Archive embedding count mismatch: expected ${vectorUpsertQueue.length}, received ${embeddings ? embeddings.length : 0}.`
          });
        } else {
          const vectors: VectorizeVector[] = [];
          for (let idx = 0; idx < vectorUpsertQueue.length; idx++) {
            const entry = vectorUpsertQueue[idx];
            const values = embeddings[idx];
            if (!Array.isArray(values) || values.length === 0) {
              failedIdSet.add(entry.docId);
              errors.push({
                id: entry.docId,
                error: "Archive embedding model returned an empty vector."
              });
              continue;
            }
            vectors.push({
              id: entry.vectorId,
              namespace: entry.namespace,
              values,
              metadata: entry.metadata
            });
          }

          if (vectors.length > 0) {
            await env.ARCHIVE_VECTOR_INDEX.upsert(vectors);
            archiveVectorsSynced = vectors.length;
          }
        }
      } catch (err) {
        for (const entry of vectorUpsertQueue) {
          failedIdSet.add(entry.docId);
        }
        errors.push({
          error: `Archive vector upsert failed: ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  }

  // 3. Process optional removals (soft-retire in DO, delete from D1/Vectorize archive)
  if (removedIds.length > 0) {
    if (requestedTarget === "ledger" || requestedTarget === "both") {
      for (const id of removedIds) {
        try {
          const res = await stub.forgetMemory({
            memoryId: id,
            mode: "soft_retire",
            reason: `Removed during federation sync (${source})`,
            clientId: effectiveClientId
          });
          if (res.deleted) removedLedger++;
        } catch (err) {
          failedIdSet.add(id);
          errors.push({
            id,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }
    }

    if (
      (requestedTarget === "archive" || requestedTarget === "both") &&
      config.archiveDbEnabled &&
      env.ARCHIVE_DB
    ) {
      const docsTable = config.archiveDocsTable;
      const vectorIdsToDelete: string[] = [];

      // F12: Resolve exact doc_id(s) before deleting so rel_path removals also clean Vectorize
      for (const id of removedIds) {
        try {
          const matchedRows = await env.ARCHIVE_DB.prepare(
            `SELECT doc_id FROM ${docsTable} WHERE doc_id = ? OR rel_path = ?`
          )
            .bind(id, id)
            .all<{ doc_id?: string }>();

          for (const row of matchedRows?.results ?? []) {
            if (row.doc_id) {
              vectorIdsToDelete.push(await deriveArchiveVectorId(String(row.doc_id)));
            }
          }
          // Also include the hashed input id in case the row was already missing from D1
          vectorIdsToDelete.push(await deriveArchiveVectorId(id));

          const delRes = await env.ARCHIVE_DB.prepare(
            `DELETE FROM ${docsTable} WHERE doc_id = ? OR rel_path = ?`
          )
            .bind(id, id)
            .run();
          const changes = Number(
            (delRes as { meta?: { changes?: number } })?.meta?.changes ?? 0
          );
          if (changes > 0) {
            removedArchive += changes;
          }
        } catch (err) {
          failedIdSet.add(id);
          errors.push({
            id,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }

      if (config.archiveVectorEnabled && env.ARCHIVE_VECTOR_INDEX && vectorIdsToDelete.length > 0) {
        try {
          await env.ARCHIVE_VECTOR_INDEX.deleteByIds(Array.from(new Set(vectorIdsToDelete)));
        } catch (err) {
          errors.push({
            error: `Archive vector deletion failed: ${err instanceof Error ? err.message : String(err)}`
          });
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    source,
    target: requestedTarget,
    received: items.length,
    ledgerSynced,
    ledgerFailed,
    archiveSynced,
    archiveVectorsSynced,
    removedLedger,
    removedArchive,
    failedIds: Array.from(failedIdSet),
    errors
  };
}
