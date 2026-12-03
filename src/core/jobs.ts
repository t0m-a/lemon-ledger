import { isSafeRegexPattern, normalizeNamespace } from "../config";
import { assertContentAllowed } from "../denylist";
import type {
  AsyncJobQueueMessage,
  AsyncJobRow,
  AsyncJobStatus,
  AsyncJobType,
  ReindexMemoriesParams,
  ReplaceTextAcrossLayersParams,
  TextReplacementRule
} from "../types";
import { logMutation } from "./governance";
import {
  collectPolicyStrings,
  deleteMemoryEmbeddings,
  estimateTokens,
  runSyncTransaction,
  upsertMemoryEmbedding,
  type CoreContext
} from "./storage";

interface CompiledRule {
  regex: RegExp;
  replacement: string;
}

interface TableReplaceSample {
  id: string;
  field: string;
  before: string;
  after: string;
}

interface TableReplaceStats {
  rowsScanned: number;
  rowsMatched: number;
  fieldsMatched: number;
  samples: TableReplaceSample[];
}

interface MemoryReindexCandidate {
  id: string;
  title: string;
  summary: string | null;
  content: string;
  namespace: string;
  memory_type: string;
  importance: number;
}

function nowEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function checkPolicy(ctx: CoreContext, texts: Array<string | undefined | null>): void {
  if (ctx.beforePersist) {
    ctx.beforePersist(texts);
  } else if (ctx.env.CONTENT_DENYLIST_B64) {
    assertContentAllowed(texts, ctx.env.CONTENT_DENYLIST_B64);
  }
}

function mapAsyncJobRow(row: Record<string, SqlStorageValue>): AsyncJobRow {
  return {
    job_id: String(row.job_id),
    job_type: String(row.job_type) as AsyncJobType,
    status: String(row.status) as AsyncJobStatus,
    payload_json:
      row.payload_json !== null && row.payload_json !== undefined ? String(row.payload_json) : null,
    result_json:
      row.result_json !== null && row.result_json !== undefined ? String(row.result_json) : null,
    error: row.error !== null && row.error !== undefined ? String(row.error) : null,
    attempts: Number(row.attempts ?? 0),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0)
  };
}

function getAsyncJobById(sql: SqlStorage, jobId: string): AsyncJobRow {
  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT job_id, job_type, status, payload_json, result_json, error, attempts, created_at, updated_at
       FROM async_jobs
       WHERE job_id = ?
       LIMIT 1`,
      jobId
    )
    .toArray();
  if (rows.length === 0) {
    throw new Error(`Async job '${jobId}' not found`);
  }
  return mapAsyncJobRow(rows[0]);
}

const MAX_REPLACE_RULES = 20;
const MAX_REPLACE_PATTERN_LENGTH = 200;
const MAX_REPLACE_VALUE_LENGTH = 2000;

function compileReplacementRules(rules: TextReplacementRule[]): CompiledRule[] {
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new Error("text_replace_cross_layer requires a non-empty rules array");
  }
  if (rules.length > MAX_REPLACE_RULES) {
    throw new Error(
      `text_replace_cross_layer supports at most ${MAX_REPLACE_RULES} rules per job (received ${rules.length})`
    );
  }

  return rules.map((rule, index) => {
    if (!rule || typeof rule.pattern !== "string" || rule.pattern.length === 0) {
      throw new Error(`Replacement rule[${index}] requires a non-empty pattern string`);
    }
    if (rule.pattern.length > MAX_REPLACE_PATTERN_LENGTH) {
      throw new Error(
        `Replacement rule[${index}] pattern exceeds maximum length of ${MAX_REPLACE_PATTERN_LENGTH} characters`
      );
    }
    if (!isSafeRegexPattern(rule.pattern)) {
      throw new Error(
        `Replacement rule[${index}] rejected by safe-regex guard (nested quantifiers or backreferences are disallowed)`
      );
    }
    if (typeof rule.replacement !== "string") {
      throw new Error(`Replacement rule[${index}] requires a string replacement`);
    }
    if (rule.replacement.length > MAX_REPLACE_VALUE_LENGTH) {
      throw new Error(
        `Replacement rule[${index}] replacement exceeds maximum length of ${MAX_REPLACE_VALUE_LENGTH} characters`
      );
    }

    const rawFlags = typeof rule.flags === "string" ? rule.flags : "g";
    const effectiveFlags = rawFlags.includes("g") ? rawFlags : `${rawFlags}g`;

    try {
      // Validate raw flags first, then ensure global flag for full replacement
      new RegExp(rule.pattern, rawFlags);
      const regex = new RegExp(rule.pattern, effectiveFlags);
      return { regex, replacement: rule.replacement };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid regex in replacement rule[${index}]: ${msg}`);
    }
  });
}

function applyRules(
  input: string | null | undefined,
  compiledRules: CompiledRule[]
): { changed: boolean; value: string | null } {
  if (input === null || input === undefined) {
    return { changed: false, value: null };
  }
  let current = String(input);
  let changed = false;
  for (const rule of compiledRules) {
    rule.regex.lastIndex = 0;
    const next = current.replace(rule.regex, rule.replacement);
    if (next !== current) {
      changed = true;
      current = next;
    }
  }
  return { changed, value: current };
}

function replaceJsonStringValues(
  node: unknown,
  compiledRules: CompiledRule[]
): { changed: boolean; value: unknown } {
  if (typeof node === "string") {
    const res = applyRules(node, compiledRules);
    return { changed: res.changed, value: res.changed ? (res.value ?? "") : node };
  }
  if (Array.isArray(node)) {
    let anyChanged = false;
    const nextArr = node.map((item) => {
      const res = replaceJsonStringValues(item, compiledRules);
      if (res.changed) anyChanged = true;
      return res.value;
    });
    return { changed: anyChanged, value: anyChanged ? nextArr : node };
  }
  if (node !== null && typeof node === "object") {
    let anyChanged = false;
    const nextObj: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const res = replaceJsonStringValues(v, compiledRules);
      if (res.changed) anyChanged = true;
      nextObj[k] = res.value;
    }
    return { changed: anyChanged, value: anyChanged ? nextObj : node };
  }
  return { changed: false, value: node };
}

function applyRulesToJsonField(
  rawJson: string,
  compiledRules: CompiledRule[]
): { changed: boolean; value: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    const fallback = applyRules(rawJson, compiledRules);
    return { changed: fallback.changed, value: fallback.value ?? rawJson };
  }

  const replaced = replaceJsonStringValues(parsed, compiledRules);
  if (!replaced.changed) {
    return { changed: false, value: rawJson };
  }
  return { changed: true, value: JSON.stringify(replaced.value) };
}

function snippet(value: string, maxLen = 160): string {
  return value.length <= maxLen ? value : `${value.slice(0, maxLen - 3)}...`;
}

async function runReindexMemories(
  ctx: CoreContext,
  params: ReindexMemoriesParams
): Promise<Record<string, unknown>> {
  const safeParams = params ?? {};
  const limit = clampInt(safeParams.limit, 1, 5000, 500);
  const rebuildFts = safeParams.rebuildFts === true;

  if (rebuildFts) {
    runSyncTransaction(ctx, () => {
      ctx.sql.exec("DELETE FROM memories_fts");
      ctx.sql.exec(
        `INSERT INTO memories_fts(rowid, id, namespace, title, content, summary)
         SELECT rowid, id, namespace, title, content, COALESCE(summary, '')
         FROM memories
         WHERE superseded_by IS NULL`
      );
    });
  }

  const clauses: string[] = ["superseded_by IS NULL"];
  const bindings: unknown[] = [];

  if (Array.isArray(safeParams.memoryIds) && safeParams.memoryIds.length > 0) {
    const cleanIds = Array.from(
      new Set(safeParams.memoryIds.map((id) => String(id).trim()).filter(Boolean))
    );
    if (cleanIds.length === 0) {
      return {
        scanned: 0,
        reindexed: 0,
        ftsRebuilt: rebuildFts,
        memoryIds: []
      };
    }
    clauses.push("id IN (SELECT value FROM json_each(?))");
    bindings.push(JSON.stringify(cleanIds));
  }

  if (safeParams.namespace && safeParams.namespace.trim()) {
    const ns = normalizeNamespace(safeParams.namespace, ctx.config);
    clauses.push("namespace = ?");
    bindings.push(ns);
  }

  if (typeof safeParams.hours === "number" && Number.isFinite(safeParams.hours) && safeParams.hours > 0) {
    const sinceEpoch = Math.floor(nowEpochSeconds() - safeParams.hours * 3600);
    clauses.push("updated_at >= ?");
    bindings.push(sinceEpoch);
  }

  const rows = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT id, namespace, memory_type, title, content, summary, importance
       FROM memories
       WHERE ${clauses.join(" AND ")}
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
      ...bindings,
      limit
    )
    .toArray();

  const reindexedIds: string[] = [];
  for (const row of rows) {
    const id = String(row.id);
    const title = String(row.title ?? "");
    const summary =
      row.summary !== null && row.summary !== undefined ? String(row.summary) : null;
    const content = String(row.content ?? "");
    const namespace = String(row.namespace ?? "global");
    const memoryType = String(row.memory_type ?? "semantic");
    const importance = Number(row.importance ?? 0.5);

    await upsertMemoryEmbedding(ctx, {
      id,
      text: [title, summary ?? "", content].filter(Boolean).join("\n"),
      namespace,
      category: memoryType,
      importance
    });
    reindexedIds.push(id);
  }

  return {
    scanned: rows.length,
    reindexed: reindexedIds.length,
    ftsRebuilt: rebuildFts,
    memoryIds: reindexedIds
  };
}

async function runTextReplaceCrossLayer(
  ctx: CoreContext,
  params: ReplaceTextAcrossLayersParams
): Promise<Record<string, unknown>> {
  const safeParams = params ?? ({} as ReplaceTextAcrossLayersParams);
  const compiledRules = compileReplacementRules(safeParams.rules);
  const dryRun = safeParams.dryRun === true;
  const reindexVectors = safeParams.reindexVectors !== false;
  const includeSourceUri = safeParams.includeSourceUri === true;
  const maxSamples = clampInt(safeParams.maxSamplesPerTable, 0, 50, 5);
  const now = nowEpochSeconds();

  if (!dryRun) {
    checkPolicy(
      ctx,
      compiledRules.map((r) => r.replacement)
    );
  }

  const tables: Record<string, TableReplaceStats> = {};
  const initStats = (): TableReplaceStats => ({
    rowsScanned: 0,
    rowsMatched: 0,
    fieldsMatched: 0,
    samples: []
  });

  const recordSample = (
    stats: TableReplaceStats,
    id: string,
    field: string,
    before: string,
    after: string
  ) => {
    if (stats.samples.length < maxSamples) {
      stats.samples.push({
        id,
        field,
        before: snippet(before),
        after: snippet(after)
      });
    }
  };

  const vectorsToReindex: MemoryReindexCandidate[] = [];

  const executeScanAndApply = () => {
    const mutatedOutputs: string[] = [];
    const pendingUpdates: Array<() => void> = [];
    const pendingVectors: MemoryReindexCandidate[] = [];

    // 1. memories
    const memStats = initStats();
    tables.memories = memStats;
    const memRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT id, namespace, memory_type, title, content, summary, source_uri,
                importance, superseded_by, metadata_json
         FROM memories`
      )
      .toArray();
    memStats.rowsScanned = memRows.length;

    for (const row of memRows) {
      const id = String(row.id);
      const oldTitle = String(row.title ?? "");
      const oldContent = String(row.content ?? "");
      const oldSummary =
        row.summary !== null && row.summary !== undefined ? String(row.summary) : null;
      const oldMeta = String(row.metadata_json ?? "{}");
      const oldSourceUri =
        row.source_uri !== null && row.source_uri !== undefined ? String(row.source_uri) : null;

      const rTitle = applyRules(oldTitle, compiledRules);
      const rContent = applyRules(oldContent, compiledRules);
      const rSummary = applyRules(oldSummary, compiledRules);
      const rMeta = applyRulesToJsonField(oldMeta, compiledRules);
      const rSource = includeSourceUri
        ? applyRules(oldSourceUri, compiledRules)
        : { changed: false, value: oldSourceUri };

      const changedFields: Array<[string, string, string]> = [];
      if (rTitle.changed) changedFields.push(["title", oldTitle, rTitle.value ?? ""]);
      if (rContent.changed) changedFields.push(["content", oldContent, rContent.value ?? ""]);
      if (rSummary.changed) changedFields.push(["summary", oldSummary ?? "", rSummary.value ?? ""]);
      if (rMeta.changed) changedFields.push(["metadata_json", oldMeta, rMeta.value ?? "{}"]);
      if (rSource.changed) {
        changedFields.push(["source_uri", oldSourceUri ?? "", rSource.value ?? ""]);
      }

      if (changedFields.length === 0) continue;

      memStats.rowsMatched++;
      memStats.fieldsMatched += changedFields.length;
      for (const [field, before, after] of changedFields) {
        recordSample(memStats, id, field, before, after);
        if (!dryRun) {
          mutatedOutputs.push(after);
          if (field === "metadata_json") {
            try {
              collectPolicyStrings(JSON.parse(after), mutatedOutputs);
            } catch {
              // Ignore non-JSON fallback strings
            }
          }
        }
      }

      if (!dryRun) {
        const newTitle = rTitle.value ?? oldTitle;
        const newContent = rContent.value ?? oldContent;
        const newSummary = rSummary.changed ? rSummary.value : oldSummary;
        const newMeta = rMeta.value ?? oldMeta;
        const newSource = rSource.changed ? rSource.value : oldSourceUri;
        const newTokens = estimateTokens(
          [newTitle, newContent, newSummary ?? ""].filter(Boolean).join("\n")
        );
        const importance = Number(row.importance ?? 0.5);
        const namespace = String(row.namespace ?? "global");
        const memoryType = String(row.memory_type ?? "semantic");

        pendingUpdates.push(() => {
          ctx.sql.exec(
            `UPDATE memories
             SET title = ?, content = ?, summary = ?, metadata_json = ?,
                 source_uri = ?, token_count = ?, updated_at = ?
             WHERE id = ?`,
            newTitle,
            newContent,
            newSummary,
            newMeta,
            newSource,
            newTokens,
            now,
            id
          );

          logMutation(ctx.sql, {
            memoryId: id,
            namespace,
            memoryType,
            operation: "UPDATE",
            clientId: "async-job",
            beforeData: {
              title: oldTitle,
              content: oldContent,
              summary: oldSummary,
              importance
            },
            afterData: {
              title: newTitle,
              content: newContent,
              summary: newSummary,
              importance
            },
            sourceUri: newSource,
            createdAt: now
          });
        });

        const isActive = row.superseded_by === null || row.superseded_by === undefined;
        if (isActive && (rTitle.changed || rContent.changed || rSummary.changed)) {
          pendingVectors.push({
            id,
            title: newTitle,
            summary: newSummary,
            content: newContent,
            namespace,
            memory_type: memoryType,
            importance
          });
        }
      }
    }

    // 2. decisions
    const decStats = initStats();
    tables.decisions = decStats;
    const decRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT decision_id, title, decision, rationale FROM decisions"
      )
      .toArray();
    decStats.rowsScanned = decRows.length;

    for (const row of decRows) {
      const id = String(row.decision_id);
      const oldTitle = String(row.title ?? "");
      const oldDec = String(row.decision ?? "");
      const oldRat = String(row.rationale ?? "");

      const rTitle = applyRules(oldTitle, compiledRules);
      const rDec = applyRules(oldDec, compiledRules);
      const rRat = applyRules(oldRat, compiledRules);

      const changedFields: Array<[string, string, string]> = [];
      if (rTitle.changed) changedFields.push(["title", oldTitle, rTitle.value ?? ""]);
      if (rDec.changed) changedFields.push(["decision", oldDec, rDec.value ?? ""]);
      if (rRat.changed) changedFields.push(["rationale", oldRat, rRat.value ?? ""]);

      if (changedFields.length === 0) continue;

      decStats.rowsMatched++;
      decStats.fieldsMatched += changedFields.length;
      for (const [field, before, after] of changedFields) {
        recordSample(decStats, id, field, before, after);
        if (!dryRun) {
          mutatedOutputs.push(after);
        }
      }

      if (!dryRun) {
        const nextTitle = rTitle.value ?? oldTitle;
        const nextDec = rDec.value ?? oldDec;
        const nextRat = rRat.value ?? oldRat;
        pendingUpdates.push(() => {
          ctx.sql.exec(
            "UPDATE decisions SET title = ?, decision = ?, rationale = ? WHERE decision_id = ?",
            nextTitle,
            nextDec,
            nextRat,
            id
          );
        });
      }
    }

    // 3. entities
    const entStats = initStats();
    tables.entities = entStats;
    const entRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT entity_id, canonical_name, description, attributes_json FROM entities"
      )
      .toArray();
    entStats.rowsScanned = entRows.length;

    for (const row of entRows) {
      const id = String(row.entity_id);
      const oldName = String(row.canonical_name ?? "");
      const oldDesc =
        row.description !== null && row.description !== undefined ? String(row.description) : null;
      const oldAttr = String(row.attributes_json ?? "{}");

      const rName = applyRules(oldName, compiledRules);
      const rDesc = applyRules(oldDesc, compiledRules);
      const rAttr = applyRulesToJsonField(oldAttr, compiledRules);

      const changedFields: Array<[string, string, string]> = [];
      if (rName.changed) changedFields.push(["canonical_name", oldName, rName.value ?? ""]);
      if (rDesc.changed) changedFields.push(["description", oldDesc ?? "", rDesc.value ?? ""]);
      if (rAttr.changed) changedFields.push(["attributes_json", oldAttr, rAttr.value ?? "{}"]);

      if (changedFields.length === 0) continue;

      entStats.rowsMatched++;
      entStats.fieldsMatched += changedFields.length;
      for (const [field, before, after] of changedFields) {
        recordSample(entStats, id, field, before, after);
        if (!dryRun) {
          mutatedOutputs.push(after);
          if (field === "attributes_json") {
            try {
              collectPolicyStrings(JSON.parse(after), mutatedOutputs);
            } catch {
              // Ignore non-JSON fallback strings
            }
          }
        }
      }

      if (!dryRun) {
        const nextName = rName.value ?? oldName;
        const nextDesc = rDesc.changed ? rDesc.value : oldDesc;
        const nextAttr = rAttr.value ?? oldAttr;
        pendingUpdates.push(() => {
          ctx.sql.exec(
            `UPDATE entities
             SET canonical_name = ?, description = ?, attributes_json = ?, updated_at = ?
             WHERE entity_id = ?`,
            nextName,
            nextDesc,
            nextAttr,
            now,
            id
          );
        });
      }
    }

    // 4. edges
    const edgeStats = initStats();
    tables.edges = edgeStats;
    const edgeRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT edge_id, source_entity, relation, target_entity FROM edges"
      )
      .toArray();
    edgeStats.rowsScanned = edgeRows.length;
    const simulatedEdgeIds = new Set(edgeRows.map((r) => String(r.edge_id)));

    for (const row of edgeRows) {
      const edgeId = String(row.edge_id);
      const sourceEntity = String(row.source_entity);
      const targetEntity = String(row.target_entity);
      const oldRel = String(row.relation ?? "");

      const rRel = applyRules(oldRel, compiledRules);
      if (!rRel.changed) continue;

      const normalizedRel = (rRel.value ?? oldRel).trim().toUpperCase().replace(/\s+/g, "_");
      if (!normalizedRel || normalizedRel === oldRel) continue;

      const newEdgeId = `${sourceEntity}|${normalizedRel}|${targetEntity}`;
      if (newEdgeId !== edgeId && simulatedEdgeIds.has(newEdgeId)) {
        continue;
      }

      simulatedEdgeIds.delete(edgeId);
      simulatedEdgeIds.add(newEdgeId);

      edgeStats.rowsMatched++;
      edgeStats.fieldsMatched++;
      recordSample(edgeStats, edgeId, "relation", oldRel, normalizedRel);

      if (!dryRun) {
        mutatedOutputs.push(normalizedRel, newEdgeId);
        pendingUpdates.push(() => {
          ctx.sql.exec(
            "UPDATE edges SET edge_id = ?, relation = ? WHERE edge_id = ?",
            newEdgeId,
            normalizedRel,
            edgeId
          );
        });
      }
    }

    // 5. episodic_logs
    const epiStats = initStats();
    tables.episodic_logs = epiStats;
    const epiRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>("SELECT log_id, payload FROM episodic_logs")
      .toArray();
    epiStats.rowsScanned = epiRows.length;

    for (const row of epiRows) {
      const id = String(row.log_id);
      const oldPayload = String(row.payload ?? "");
      const rPayload = applyRules(oldPayload, compiledRules);
      if (!rPayload.changed) continue;

      epiStats.rowsMatched++;
      epiStats.fieldsMatched++;
      const nextPayload = rPayload.value ?? "";
      recordSample(epiStats, id, "payload", oldPayload, nextPayload);

      if (!dryRun) {
        mutatedOutputs.push(nextPayload);
        const logIdNum = Number(row.log_id);
        pendingUpdates.push(() => {
          ctx.sql.exec(
            "UPDATE episodic_logs SET payload = ? WHERE log_id = ?",
            rPayload.value ?? oldPayload,
            logIdNum
          );
        });
      }
    }

    // 6. outcomes
    const outStats = initStats();
    tables.outcomes = outStats;
    const outRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT outcome_id, query, result_summary, failed_attempts, evidence_uri FROM outcomes"
      )
      .toArray();
    outStats.rowsScanned = outRows.length;

    for (const row of outRows) {
      const id = String(row.outcome_id);
      const oldQuery = String(row.query ?? "");
      const oldSummary = String(row.result_summary ?? "");
      const oldFailed =
        row.failed_attempts !== null && row.failed_attempts !== undefined
          ? String(row.failed_attempts)
          : null;
      const oldEvidence =
        row.evidence_uri !== null && row.evidence_uri !== undefined
          ? String(row.evidence_uri)
          : null;

      const rQuery = applyRules(oldQuery, compiledRules);
      const rSummary = applyRules(oldSummary, compiledRules);
      const rFailed = applyRules(oldFailed, compiledRules);
      const rEvidence = includeSourceUri
        ? applyRules(oldEvidence, compiledRules)
        : { changed: false, value: oldEvidence };

      const changedFields: Array<[string, string, string]> = [];
      if (rQuery.changed) changedFields.push(["query", oldQuery, rQuery.value ?? ""]);
      if (rSummary.changed) changedFields.push(["result_summary", oldSummary, rSummary.value ?? ""]);
      if (rFailed.changed) changedFields.push(["failed_attempts", oldFailed ?? "", rFailed.value ?? ""]);
      if (rEvidence.changed) {
        changedFields.push(["evidence_uri", oldEvidence ?? "", rEvidence.value ?? ""]);
      }

      if (changedFields.length === 0) continue;

      outStats.rowsMatched++;
      outStats.fieldsMatched += changedFields.length;
      for (const [field, before, after] of changedFields) {
        recordSample(outStats, id, field, before, after);
        if (!dryRun) {
          mutatedOutputs.push(after);
        }
      }

      if (!dryRun) {
        const nextQuery = rQuery.value ?? oldQuery;
        const nextSummary = rSummary.value ?? oldSummary;
        const nextFailed = rFailed.changed ? rFailed.value : oldFailed;
        const nextEvidence = rEvidence.changed ? rEvidence.value : oldEvidence;
        pendingUpdates.push(() => {
          ctx.sql.exec(
            `UPDATE outcomes
             SET query = ?, result_summary = ?, failed_attempts = ?, evidence_uri = ?
             WHERE outcome_id = ?`,
            nextQuery,
            nextSummary,
            nextFailed,
            nextEvidence,
            id
          );
        });
      }
    }

    // 7. memory_conflicts
    const conStats = initStats();
    tables.memory_conflicts = conStats;
    const conRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT conflict_id, existing_title, existing_snippet, new_title, new_snippet,
                reason, merged_content_proposal
         FROM memory_conflicts`
      )
      .toArray();
    conStats.rowsScanned = conRows.length;

    for (const row of conRows) {
      const id = String(row.conflict_id);
      const oldExistingTitle =
        row.existing_title !== null && row.existing_title !== undefined
          ? String(row.existing_title)
          : null;
      const oldExistingSnippet =
        row.existing_snippet !== null && row.existing_snippet !== undefined
          ? String(row.existing_snippet)
          : null;
      const oldNewTitle =
        row.new_title !== null && row.new_title !== undefined ? String(row.new_title) : null;
      const oldNewSnippet =
        row.new_snippet !== null && row.new_snippet !== undefined
          ? String(row.new_snippet)
          : null;
      const oldReason = String(row.reason ?? "");
      const oldMerged =
        row.merged_content_proposal !== null && row.merged_content_proposal !== undefined
          ? String(row.merged_content_proposal)
          : null;

      const rExistingTitle = applyRules(oldExistingTitle, compiledRules);
      const rExistingSnippet = applyRules(oldExistingSnippet, compiledRules);
      const rNewTitle = applyRules(oldNewTitle, compiledRules);
      const rNewSnippet = applyRules(oldNewSnippet, compiledRules);
      const rReason = applyRules(oldReason, compiledRules);
      const rMerged = applyRules(oldMerged, compiledRules);

      const changedFields: Array<[string, string, string]> = [];
      if (rExistingTitle.changed) {
        changedFields.push(["existing_title", oldExistingTitle ?? "", rExistingTitle.value ?? ""]);
      }
      if (rExistingSnippet.changed) {
        changedFields.push([
          "existing_snippet",
          oldExistingSnippet ?? "",
          rExistingSnippet.value ?? ""
        ]);
      }
      if (rNewTitle.changed) {
        changedFields.push(["new_title", oldNewTitle ?? "", rNewTitle.value ?? ""]);
      }
      if (rNewSnippet.changed) {
        changedFields.push(["new_snippet", oldNewSnippet ?? "", rNewSnippet.value ?? ""]);
      }
      if (rReason.changed) {
        changedFields.push(["reason", oldReason, rReason.value ?? ""]);
      }
      if (rMerged.changed) {
        changedFields.push(["merged_content_proposal", oldMerged ?? "", rMerged.value ?? ""]);
      }

      if (changedFields.length === 0) continue;

      conStats.rowsMatched++;
      conStats.fieldsMatched += changedFields.length;
      for (const [field, before, after] of changedFields) {
        recordSample(conStats, id, field, before, after);
        if (!dryRun) {
          mutatedOutputs.push(after);
        }
      }

      if (!dryRun) {
        const nextExistingTitle = rExistingTitle.changed ? rExistingTitle.value : oldExistingTitle;
        const nextExistingSnippet = rExistingSnippet.changed
          ? rExistingSnippet.value
          : oldExistingSnippet;
        const nextNewTitle = rNewTitle.changed ? rNewTitle.value : oldNewTitle;
        const nextNewSnippet = rNewSnippet.changed ? rNewSnippet.value : oldNewSnippet;
        const nextReason = rReason.value ?? oldReason;
        const nextMerged = rMerged.changed ? rMerged.value : oldMerged;
        const conflictIdNum = Number(row.conflict_id);
        pendingUpdates.push(() => {
          ctx.sql.exec(
            `UPDATE memory_conflicts
             SET existing_title = ?, existing_snippet = ?, new_title = ?, new_snippet = ?,
                 reason = ?, merged_content_proposal = ?
             WHERE conflict_id = ?`,
            nextExistingTitle,
            nextExistingSnippet,
            nextNewTitle,
            nextNewSnippet,
            nextReason,
            nextMerged,
            conflictIdNum
          );
        });
      }
    }

    // 8. memory_validations
    const valStats = initStats();
    tables.memory_validations = valStats;
    const valRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT validation_id, notes, evidence_uri FROM memory_validations"
      )
      .toArray();
    valStats.rowsScanned = valRows.length;

    for (const row of valRows) {
      const id = String(row.validation_id);
      const oldNotes = row.notes !== null && row.notes !== undefined ? String(row.notes) : null;
      const oldEvidence =
        row.evidence_uri !== null && row.evidence_uri !== undefined
          ? String(row.evidence_uri)
          : null;

      const rNotes = applyRules(oldNotes, compiledRules);
      const rEvidence = includeSourceUri
        ? applyRules(oldEvidence, compiledRules)
        : { changed: false, value: oldEvidence };

      const changedFields: Array<[string, string, string]> = [];
      if (rNotes.changed) changedFields.push(["notes", oldNotes ?? "", rNotes.value ?? ""]);
      if (rEvidence.changed) {
        changedFields.push(["evidence_uri", oldEvidence ?? "", rEvidence.value ?? ""]);
      }

      if (changedFields.length === 0) continue;

      valStats.rowsMatched++;
      valStats.fieldsMatched += changedFields.length;
      for (const [field, before, after] of changedFields) {
        recordSample(valStats, id, field, before, after);
        if (!dryRun) {
          mutatedOutputs.push(after);
        }
      }

      if (!dryRun) {
        const nextNotes = rNotes.changed ? rNotes.value : oldNotes;
        const nextEvidence = rEvidence.changed ? rEvidence.value : oldEvidence;
        const valIdNum = Number(row.validation_id);
        pendingUpdates.push(() => {
          ctx.sql.exec(
            "UPDATE memory_validations SET notes = ?, evidence_uri = ? WHERE validation_id = ?",
            nextNotes,
            nextEvidence,
            valIdNum
          );
        });
      }
    }

    // 9. consolidation_runs
    const runStats = initStats();
    tables.consolidation_runs = runStats;
    const runRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT run_id, digest_title, digest_content FROM consolidation_runs"
      )
      .toArray();
    runStats.rowsScanned = runRows.length;

    for (const row of runRows) {
      const id = String(row.run_id);
      const oldTitle =
        row.digest_title !== null && row.digest_title !== undefined
          ? String(row.digest_title)
          : null;
      const oldContent =
        row.digest_content !== null && row.digest_content !== undefined
          ? String(row.digest_content)
          : null;

      const rTitle = applyRules(oldTitle, compiledRules);
      const rContent = applyRules(oldContent, compiledRules);

      const changedFields: Array<[string, string, string]> = [];
      if (rTitle.changed) changedFields.push(["digest_title", oldTitle ?? "", rTitle.value ?? ""]);
      if (rContent.changed) {
        changedFields.push(["digest_content", oldContent ?? "", rContent.value ?? ""]);
      }

      if (changedFields.length === 0) continue;

      runStats.rowsMatched++;
      runStats.fieldsMatched += changedFields.length;
      for (const [field, before, after] of changedFields) {
        recordSample(runStats, id, field, before, after);
        if (!dryRun) {
          mutatedOutputs.push(after);
        }
      }

      if (!dryRun) {
        const nextTitle = rTitle.changed ? rTitle.value : oldTitle;
        const nextContent = rContent.changed ? rContent.value : oldContent;
        const runIdNum = Number(row.run_id);
        pendingUpdates.push(() => {
          ctx.sql.exec(
            "UPDATE consolidation_runs SET digest_title = ?, digest_content = ? WHERE run_id = ?",
            nextTitle,
            nextContent,
            runIdNum
          );
        });
      }
    }

    if (!dryRun) {
      if (mutatedOutputs.length > 0) {
        checkPolicy(ctx, mutatedOutputs);
      }
      for (const applyUpdate of pendingUpdates) {
        applyUpdate();
      }
      vectorsToReindex.push(...pendingVectors);
    }
  };

  if (dryRun) {
    executeScanAndApply();
  } else {
    runSyncTransaction(ctx, executeScanAndApply);
  }

  let vectorsReindexed = 0;
  const failedVectorIds: string[] = [];
  if (!dryRun && reindexVectors && vectorsToReindex.length > 0) {
    for (const mem of vectorsToReindex) {
      try {
        await upsertMemoryEmbedding(ctx, {
          id: mem.id,
          text: [mem.title, mem.summary ?? "", mem.content].filter(Boolean).join("\n"),
          namespace: mem.namespace,
          category: mem.memory_type,
          importance: mem.importance
        });
        vectorsReindexed++;
      } catch {
        failedVectorIds.push(mem.id);
      }
    }
    if (failedVectorIds.length > 0) {
      // Purge stale vectors so semantic recall does not serve pre-replacement embeddings
      try {
        await deleteMemoryEmbeddings(ctx, failedVectorIds);
      } catch {
        // Best-effort stale-vector eviction
      }
    }
  }

  let totalRowsUpdated = 0;
  let totalFieldsUpdated = 0;
  for (const stats of Object.values(tables)) {
    totalRowsUpdated += stats.rowsMatched;
    totalFieldsUpdated += stats.fieldsMatched;
  }

  return {
    dryRun,
    totalRowsUpdated,
    totalFieldsUpdated,
    vectorsReindexed,
    failedVectorIds,
    vectorSyncComplete: failedVectorIds.length === 0,
    tables
  };
}

export async function enqueueOrRunJob(
  ctx: CoreContext,
  jobType: AsyncJobType,
  payload: ReindexMemoriesParams | ReplaceTextAcrossLayersParams
): Promise<{ jobId: string; mode: "queued" | "sync"; status: AsyncJobStatus }> {
  if (jobType !== "reindex_memories" && jobType !== "text_replace_cross_layer") {
    throw new Error(`Unsupported async job type: ${String(jobType)}`);
  }

  const jobId = `job_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = nowEpochSeconds();
  const payloadJson = JSON.stringify(payload ?? {});

  runSyncTransaction(ctx, () => {
    ctx.sql.exec(
      `INSERT INTO async_jobs (job_id, job_type, status, payload_json, attempts, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, 0, ?, ?)`,
      jobId,
      jobType,
      payloadJson,
      now,
      now
    );
  });

  const message: AsyncJobQueueMessage = {
    jobId,
    jobType,
    payload: payload ?? ({} as ReindexMemoriesParams)
  };

  if (ctx.env.LEDGER_QUEUE && typeof ctx.env.LEDGER_QUEUE.send === "function") {
    try {
      await ctx.env.LEDGER_QUEUE.send(message);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const failTime = nowEpochSeconds();
      runSyncTransaction(ctx, () => {
        ctx.sql.exec(
          `UPDATE async_jobs
           SET status = 'failed', error = ?, updated_at = ?
           WHERE job_id = ?`,
          errMsg,
          failTime,
          jobId
        );
      });
      throw err;
    }
    return {
      jobId,
      mode: "queued",
      status: "queued"
    };
  }

  const completed = await processQueuedJob(ctx, message);
  return {
    jobId,
    mode: "sync",
    status: completed.status
  };
}

export async function processQueuedJob(
  ctx: CoreContext,
  message: AsyncJobQueueMessage
): Promise<AsyncJobRow> {
  const jobId = (message.jobId ?? "").trim();
  if (!jobId) {
    throw new Error("processQueuedJob requires a non-empty jobId");
  }
  const jobType = message.jobType;
  if (jobType !== "reindex_memories" && jobType !== "text_replace_cross_layer") {
    throw new Error(`Unsupported async job type: ${String(jobType)}`);
  }

  const startTime = nowEpochSeconds();
  const payloadJson = JSON.stringify(message.payload ?? {});

  const claimResult = runSyncTransaction(ctx, () => {
    ctx.sql.exec(
      `INSERT OR IGNORE INTO async_jobs (
         job_id, job_type, status, payload_json, attempts, created_at, updated_at
       ) VALUES (?, ?, 'queued', ?, 0, ?, ?)`,
      jobId,
      jobType,
      payloadJson,
      startTime,
      startTime
    );

    const existing = getAsyncJobById(ctx.sql, jobId);
    // Idempotency guard for at-least-once Queue redelivery: never re-run completed or in-flight jobs
    if (existing.status === "completed" || existing.status === "running") {
      return { claimed: false as const, existing };
    }

    ctx.sql.exec(
      `UPDATE async_jobs
       SET status = 'running', attempts = attempts + 1, error = NULL, updated_at = ?
       WHERE job_id = ? AND status IN ('queued', 'failed')`,
      startTime,
      jobId
    );
    return { claimed: true as const, existing: null };
  });

  if (!claimResult.claimed) {
    return claimResult.existing;
  }

  try {
    const result =
      jobType === "reindex_memories"
        ? await runReindexMemories(ctx, message.payload as ReindexMemoriesParams)
        : await runTextReplaceCrossLayer(ctx, message.payload as ReplaceTextAcrossLayersParams);

    const endTime = nowEpochSeconds();
    runSyncTransaction(ctx, () => {
      ctx.sql.exec(
        `UPDATE async_jobs
         SET status = 'completed', result_json = ?, error = NULL, updated_at = ?
         WHERE job_id = ? AND status = 'running'`,
        JSON.stringify(result),
        endTime,
        jobId
      );
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const endTime = nowEpochSeconds();
    runSyncTransaction(ctx, () => {
      ctx.sql.exec(
        `UPDATE async_jobs
         SET status = 'failed', error = ?, updated_at = ?
         WHERE job_id = ? AND status = 'running'`,
        errMsg,
        endTime,
        jobId
      );
    });
  }

  return getAsyncJobById(ctx.sql, jobId);
}
