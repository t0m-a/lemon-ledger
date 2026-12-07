import { normalizeNamespace, resolveClientId } from "../config";
import { assertContentAllowed, checkContentPolicy, ContentPolicyError } from "../denylist";
import { createLlmProvider } from "../llm-provider";
import type {
  ConsolidationResult,
  EntityType,
  EpisodicEventType,
  EpisodicLogRow,
  GraphTripleInput,
  LogEpisodicEventParams,
  LogEpisodicEventResult
} from "../types";
import { auditContradictions, auditFailureOutcomes, logMutation } from "./governance";
import { serializeSourceEventIds } from "./event-log";
import { upsertGraphTriplesSync } from "./graph";
import {
  deterministicId,
  estimateTokens,
  getMemoryById,
  runSyncTransaction,
  upsertMemoryEmbedding,
  type CoreContext
} from "./storage";

const VALID_EPISODIC_EVENT_TYPES = new Set<EpisodicEventType>([
  "tool_call",
  "observation",
  "checkpoint",
  "architecture_review",
  "bug_resolution",
  "error_resolution"
]);

const VALID_ENTITY_TYPES = new Set<EntityType>([
  "device",
  "service",
  "domain",
  "project",
  "concept",
  "person"
]);

const DAY_MS = 86_400_000;
const DAY_SECONDS = 86_400;

interface ParsedDigest {
  title: string;
  summary: string | null;
  content: string;
  importance: number;
  namespace?: string;
  triples: GraphTripleInput[];
}

function nowEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function checkPolicy(ctx: CoreContext, texts: Array<string | undefined | null>): void {
  if (ctx.beforePersist) {
    ctx.beforePersist(texts);
  } else if (ctx.env.CONTENT_DENYLIST_B64) {
    assertContentAllowed(texts, ctx.env.CONTENT_DENYLIST_B64);
  }
}

function clamp01(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  return trimmed;
}

function sanitizeTriples(rawTriples: unknown): GraphTripleInput[] {
  if (!Array.isArray(rawTriples)) return [];
  const valid: GraphTripleInput[] = [];
  for (const item of rawTriples) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const subjectId = typeof rec.subjectId === "string" ? rec.subjectId.trim() : "";
    const relation = typeof rec.relation === "string" ? rec.relation.trim() : "";
    const objectId = typeof rec.objectId === "string" ? rec.objectId.trim() : "";
    if (!subjectId || !relation || !objectId) continue;

    const subjectType =
      typeof rec.subjectType === "string" && VALID_ENTITY_TYPES.has(rec.subjectType as EntityType)
        ? (rec.subjectType as EntityType)
        : undefined;
    const objectType =
      typeof rec.objectType === "string" && VALID_ENTITY_TYPES.has(rec.objectType as EntityType)
        ? (rec.objectType as EntityType)
        : undefined;

    valid.push({
      subjectId,
      subjectName: typeof rec.subjectName === "string" ? rec.subjectName.trim() : undefined,
      subjectType,
      relation,
      objectId,
      objectName: typeof rec.objectName === "string" ? rec.objectName.trim() : undefined,
      objectType,
      weight:
        typeof rec.weight === "number" && Number.isFinite(rec.weight) ? rec.weight : undefined
    });
  }
  return valid;
}

function parseConsolidationDigest(rawText: string): ParsedDigest | null {
  const cleaned = stripMarkdownFences(rawText);
  if (!cleaned) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace === -1 || lastBrace <= firstBrace) {
      return null;
    }
    try {
      parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const rec = parsed as Record<string, unknown>;
  const title = typeof rec.title === "string" ? rec.title.trim() : "";
  const content = typeof rec.content === "string" ? rec.content.trim() : "";
  if (!title || !content) {
    return null;
  }

  const summary =
    typeof rec.summary === "string" && rec.summary.trim() ? rec.summary.trim() : null;
  const importance = clamp01(rec.importance, 0.7);
  const namespace =
    typeof rec.namespace === "string" && rec.namespace.trim() ? rec.namespace.trim() : undefined;
  const triples = sanitizeTriples(rec.triples);

  return {
    title,
    summary,
    content,
    importance,
    namespace,
    triples
  };
}

function buildFallbackDigest(logs: EpisodicLogRow[], defaultNamespace: string): ParsedDigest {
  const sessions = Array.from(new Set(logs.map((l) => l.session_id)));
  const clients = Array.from(new Set(logs.map((l) => l.client_id)));
  const earliestSec = logs[0]?.created_at ?? nowEpochSeconds();
  const dateLabel = new Date(earliestSec * 1000).toISOString().slice(0, 10);

  const title = `Episodic Consolidation Digest (${dateLabel}, ${logs.length} events)`;
  const summary = `Consolidated ${logs.length} episodic events across ${sessions.length} session(s) from ${clients.join(", ")}.`;

  const lines = [
    `Consolidated ${logs.length} episodic log event(s) across session(s): ${sessions.join(", ")}.`,
    `Contributing clients: ${clients.join(", ")}.`,
    "",
    "Events:"
  ];

  for (const log of logs) {
    const ts = new Date(log.created_at * 1000).toISOString();
    const snippet = log.payload.replace(/\s+/g, " ").trim().slice(0, 280);
    lines.push(
      `- [${ts}] (${log.event_type} | session=${log.session_id} | client=${log.client_id}) ${snippet}`
    );
  }

  return {
    title,
    summary,
    content: lines.join("\n"),
    importance: 0.7,
    namespace: defaultNamespace,
    triples: []
  };
}

function refreshEntityPageRankSync(sql: SqlStorage, now: number): void {
  const entityRows = sql
    .exec<Record<string, SqlStorageValue>>(
      "SELECT entity_id, pagerank_score FROM entities"
    )
    .toArray();
  if (entityRows.length === 0) return;

  const edgeRows = sql
    .exec<Record<string, SqlStorageValue>>(
      "SELECT source_entity, target_entity, weight FROM edges WHERE valid_until IS NULL"
    )
    .toArray();

  const currentScores = new Map<string, number>();
  const adjacency = new Map<string, Array<{ neighbor: string; weight: number }>>();
  const weightedDegree = new Map<string, number>();

  for (const row of entityRows) {
    const id = String(row.entity_id);
    currentScores.set(id, Number(row.pagerank_score ?? 0.15));
    adjacency.set(id, []);
    weightedDegree.set(id, 0);
  }

  if (edgeRows.length === 0) {
    for (const [id, prev] of currentScores.entries()) {
      if (Math.abs(prev - 0.15) > 1e-6) {
        sql.exec(
          "UPDATE entities SET pagerank_score = 0.15, updated_at = ? WHERE entity_id = ?",
          now,
          id
        );
      }
    }
    return;
  }

  for (const row of edgeRows) {
    const src = String(row.source_entity);
    const dst = String(row.target_entity);
    const w = Math.max(0.01, Number(row.weight ?? 1.0));
    if (!adjacency.has(src) || !adjacency.has(dst)) continue;

    adjacency.get(src)!.push({ neighbor: dst, weight: w });
    weightedDegree.set(src, (weightedDegree.get(src) ?? 0) + w);

    if (src !== dst) {
      adjacency.get(dst)!.push({ neighbor: src, weight: w });
      weightedDegree.set(dst, (weightedDegree.get(dst) ?? 0) + w);
    }
  }

  const ranks = new Map<string, number>();
  for (const id of currentScores.keys()) {
    const deg = weightedDegree.get(id) ?? 0;
    ranks.set(id, deg > 0 ? 0.15 + Math.min(0.5, deg * 0.05) : 0.15);
  }

  const damping = 0.85;
  const iterations = 20;
  for (let iter = 0; iter < iterations; iter++) {
    const nextRanks = new Map<string, number>();
    for (const [nodeId, neighbors] of adjacency.entries()) {
      if (neighbors.length === 0) {
        nextRanks.set(nodeId, 0.15);
        continue;
      }
      let rankSum = 0;
      for (const edge of neighbors) {
        const neighborDeg = weightedDegree.get(edge.neighbor) ?? 1;
        const neighborRank = ranks.get(edge.neighbor) ?? 0.15;
        rankSum += (neighborRank * edge.weight) / neighborDeg;
      }
      const rawScore = 0.15 + damping * rankSum;
      const clamped = Math.min(10.0, Math.max(0.05, rawScore));
      nextRanks.set(nodeId, Math.round(clamped * 1_000_000) / 1_000_000);
    }
    for (const [k, v] of nextRanks.entries()) {
      ranks.set(k, v);
    }
  }

  for (const [id, nextScore] of ranks.entries()) {
    const prevScore = currentScores.get(id) ?? 0.15;
    if (Math.abs(nextScore - prevScore) > 1e-6) {
      sql.exec(
        "UPDATE entities SET pagerank_score = ?, updated_at = ? WHERE entity_id = ?",
        nextScore,
        now,
        id
      );
    }
  }
}

function applyTemporalDecaySync(
  sql: SqlStorage,
  halfLifeDays: number,
  now: number
): number {
  const safeHalfLife = Math.max(1, Number.isFinite(halfLifeDays) ? halfLifeDays : 30);
  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT id, confidence, updated_at, last_accessed_at
       FROM memories
       WHERE superseded_by IS NULL
         AND validated_count = 0
         AND (last_validated_at IS NULL OR invalidated_count > 0)`
    )
    .toArray();

  let decayedCount = 0;
  for (const row of rows) {
    const id = String(row.id);
    const currentConfidence = clamp01(Number(row.confidence ?? 1.0), 1.0);
    const lastActivity = Math.max(
      Number(row.updated_at ?? 0),
      Number(row.last_accessed_at ?? 0)
    );
    const ageDays = Math.max(0, (now - lastActivity) / DAY_SECONDS);
    if (ageDays <= safeHalfLife) {
      continue;
    }

    const targetFloor = Math.max(
      0.1,
      Math.exp((-Math.LN2 * (ageDays - safeHalfLife)) / safeHalfLife)
    );
    const nextConfidence = Number(
      Math.max(0.1, Math.min(currentConfidence, targetFloor)).toFixed(4)
    );

    if (nextConfidence < currentConfidence - 1e-6) {
      sql.exec("UPDATE memories SET confidence = ? WHERE id = ?", nextConfidence, id);
      decayedCount++;
    }
  }

  return decayedCount;
}

export function computeNextAlarmMs(hourUtc: number, nowMs = Date.now()): number {
  const hour = Number.isFinite(hourUtc) ? Math.min(23, Math.max(0, Math.trunc(hourUtc))) : 7;
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const d = new Date(safeNow);
  let target = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, 0, 0, 0);
  if (target <= safeNow) {
    target += DAY_MS;
  }
  return target;
}

export async function ensureConsolidationAlarm(ctx: CoreContext): Promise<number | null> {
  if (!ctx.storage?.getAlarm || !ctx.storage?.setAlarm) {
    return null;
  }
  const existing = await ctx.storage.getAlarm();
  const nowMs = Date.now();
  if (existing !== null && Number.isFinite(existing) && existing > nowMs) {
    return existing;
  }
  const nextMs = computeNextAlarmMs(ctx.config.consolidation.hourUtc, nowMs);
  await ctx.storage.setAlarm(nextMs);
  return nextMs;
}

export async function logEpisodicEvent(
  ctx: CoreContext,
  params: LogEpisodicEventParams
): Promise<LogEpisodicEventResult> {
  const sessionId = (params.sessionId ?? "").trim();
  const payload = (params.payload ?? "").trim();
  if (!sessionId || !payload) {
    throw new Error("logEpisodicEvent requires non-empty sessionId and payload");
  }
  if (!VALID_EPISODIC_EVENT_TYPES.has(params.eventType)) {
    throw new Error(`Invalid episodic eventType: ${String(params.eventType)}`);
  }

  checkPolicy(ctx, [sessionId, payload]);

  const clientId = resolveClientId(params.clientId, undefined, "mcp-client");
  const now = nowEpochSeconds();

  const logId = runSyncTransaction(ctx, () => {
    const rows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `INSERT INTO episodic_logs (session_id, client_id, event_type, payload, consolidated, created_at)
         VALUES (?, ?, ?, ?, 0, ?)
         RETURNING log_id`,
        sessionId,
        clientId,
        params.eventType,
        payload,
        now
      )
      .toArray();
    return Number(rows[0].log_id);
  });

  const nextConsolidationAlarmMs = await ensureConsolidationAlarm(ctx);

  return {
    logId,
    sessionId,
    clientId,
    eventType: params.eventType,
    nextConsolidationAlarmMs
  };
}

export async function runConsolidation(
  ctx: CoreContext,
  triggerSource = "alarm"
): Promise<ConsolidationResult> {
  const now = nowEpochSeconds();
  const batchLimit = Math.min(
    1000,
    Math.max(1, Math.trunc(ctx.config.consolidation.maxEpisodicBatch || 100))
  );

  const pendingRows = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT log_id, session_id, client_id, event_type, payload, consolidated, created_at
       FROM episodic_logs
       WHERE consolidated = 0
       ORDER BY created_at ASC, log_id ASC
       LIMIT ?`,
      batchLimit
    )
    .toArray();

  const pendingLogs: EpisodicLogRow[] = pendingRows.map((r) => ({
    log_id: Number(r.log_id),
    session_id: String(r.session_id),
    client_id: String(r.client_id),
    event_type: String(r.event_type) as EpisodicEventType,
    payload: String(r.payload),
    consolidated: Number(r.consolidated ?? 0),
    created_at: Number(r.created_at ?? 0)
  }));

  let runId: number | null = null;
  let eventsProcessed = 0;
  let digestMemoryId: string | null = null;
  let conflictsDetected = 0;
  let failureOutcomeAuditsCount = 0;
  let decayedMemories = 0;
  let nextAlarmMs: number | null = null;
  let vectorRecord: {
    id: string;
    text: string;
    namespace: string;
    category: string;
    importance: number;
  } | null = null;

  try {
    if (pendingLogs.length > 0) {
    let llmRawText: string | null = null;
    let llmFailed = false;

    try {
      const llm = ctx.llm ?? createLlmProvider(ctx.env, ctx.config);
      const serializedEvents = pendingLogs.map((l) => ({
        logId: l.log_id,
        sessionId: l.session_id,
        clientId: l.client_id,
        eventType: l.event_type,
        createdAt: l.created_at,
        payload: l.payload.slice(0, 4000)
      }));

      const llmRes = await llm.chat({
        jsonMode: true,
        temperature: 0.2,
        maxTokens: 1200,
        messages: [
          {
            role: "system",
            content:
              'Distill the episodic session logs into one durable memory digest. Preserve provenance markers like [episodic:<logId>] for key findings and exact identifiers/flags. Return ONLY a JSON object with fields: {"title": string, "summary": string, "content": string, "importance": number, "namespace": string, "triples": Array<{subjectId, subjectName?, subjectType?, relation, objectId, objectName?, objectType?, weight?}>}.'
          },
          {
            role: "user",
            content: JSON.stringify({
              defaultNamespace: ctx.config.defaultNamespace,
              allowedNamespaces: ctx.config.namespaces,
              events: serializedEvents
            })
          }
        ]
      });
      llmRawText = llmRes.text;
    } catch {
      llmFailed = true;
    }

    if (!llmFailed && llmRawText !== null) {
      const parsedDigest = parseConsolidationDigest(llmRawText);
      let digest = parsedDigest ?? buildFallbackDigest(pendingLogs, ctx.config.defaultNamespace);
      let policyBlocked = false;

      const digestPolicyTexts = (candidate: ParsedDigest) => [
        candidate.title,
        candidate.content,
        candidate.summary,
        ...candidate.triples.flatMap((t) => [
          t.subjectId,
          t.subjectName,
          t.relation,
          t.objectId,
          t.objectName
        ])
      ];

      try {
        checkPolicy(ctx, digestPolicyTexts(digest));
      } catch (err) {
        if (!(err instanceof ContentPolicyError)) {
          throw err;
        }
        // Check whether individual pending logs violate the current policy (e.g. updated denylist)
        const violatingLogIds = pendingLogs
          .filter(
            (log) =>
              !checkContentPolicy(
                [log.payload, log.session_id, log.client_id],
                ctx.env.CONTENT_DENYLIST_B64
              ).allowed
          )
          .map((log) => log.log_id);

        if (violatingLogIds.length === 0 && parsedDigest !== null) {
          // LLM emitted a denied term from clean logs; try deterministic fallback digest once
          const fallback = buildFallbackDigest(pendingLogs, ctx.config.defaultNamespace);
          if (checkContentPolicy(digestPolicyTexts(fallback), ctx.env.CONTENT_DENYLIST_B64).allowed) {
            digest = fallback;
          } else {
            policyBlocked = true;
          }
        } else {
          policyBlocked = true;
        }

        if (policyBlocked) {
          const quarantineIds =
            violatingLogIds.length > 0 ? violatingLogIds : pendingLogs.map((l) => l.log_id);
          const quarantineClients = Array.from(
            new Set(
              pendingLogs
                .filter((l) => quarantineIds.includes(l.log_id))
                .map((l) => l.client_id)
            )
          );
          const quarantined = runSyncTransaction(ctx, () => {
            const unclaimed = ctx.sql
              .exec<Record<string, SqlStorageValue>>(
                `SELECT log_id FROM episodic_logs
                 WHERE consolidated = 0
                   AND log_id IN (SELECT value FROM json_each(?))`,
                JSON.stringify(quarantineIds)
              )
              .toArray()
              .map((r) => Number(r.log_id));
            if (unclaimed.length === 0) {
              return { runId: null, eventsProcessed: 0 };
            }
            // consolidated = 2 marks logs as quarantined by content policy so they never block head-of-line
            ctx.sql.exec(
              "UPDATE episodic_logs SET consolidated = 2 WHERE consolidated = 0 AND log_id IN (SELECT value FROM json_each(?))",
              JSON.stringify(unclaimed)
            );
            const runRows = ctx.sql
              .exec<Record<string, SqlStorageValue>>(
                `INSERT INTO consolidation_runs (
                   digest_memory_id, events_count, clients_json, log_ids_json,
                   digest_title, digest_content, trigger_source, created_at
                 ) VALUES (NULL, ?, ?, ?, ?, NULL, 'policy_quarantine', ?)
                 RETURNING run_id`,
                unclaimed.length,
                JSON.stringify(quarantineClients),
                JSON.stringify(unclaimed),
                "Quarantined consolidation batch (content policy)",
                now
              )
              .toArray();
            return {
              runId: Number(runRows[0].run_id),
              eventsProcessed: unclaimed.length
            };
          });
          runId = quarantined.runId;
          eventsProcessed = quarantined.eventsProcessed;
          digestMemoryId = null;
        }
      }

      if (!policyBlocked) {
      const digestNamespace = normalizeNamespace(
        digest.namespace ?? ctx.config.defaultNamespace,
        ctx.config
      );

      const logIds = pendingLogs.map((l) => l.log_id);
      const clients = Array.from(new Set(pendingLogs.map((l) => l.client_id)));
      const candidateMemId = await deterministicId(
        "mem",
        `episodic_summary\n${logIds.join(",")}`
      );
      const tokenCount = estimateTokens(
        [digest.title, digest.content, digest.summary ?? ""].filter(Boolean).join("\n")
      );
      const cleanTrigger = (triggerSource ?? "alarm").trim() || "alarm";

      const persisted = runSyncTransaction(ctx, () => {
        // Re-verify inside the write transaction that the selected logs are still unconsolidated
        // so concurrent/overlapping invocations cannot duplicate consolidation_runs or mutations.
        const stillPendingRows = ctx.sql
          .exec<Record<string, SqlStorageValue>>(
            `SELECT log_id FROM episodic_logs
             WHERE consolidated = 0
               AND log_id IN (SELECT value FROM json_each(?))`,
            JSON.stringify(logIds)
          )
          .toArray();
        if (stillPendingRows.length === 0) {
          return {
            runId: null,
            digestMemoryId: null,
            eventsProcessed: 0
          };
        }

        const claimedLogIds = stillPendingRows.map((r) => Number(r.log_id));
        const existingMem = getMemoryById(ctx.sql, candidateMemId);
        const sourceEventIdsJson = serializeSourceEventIds(claimedLogIds);
        if (existingMem) {
          ctx.sql.exec(
            `UPDATE memories
             SET namespace = ?, memory_type = 'episodic_summary', title = ?, content = ?, summary = ?,
                 token_count = ?, importance = ?, confidence = 0.7, superseded_by = NULL,
                 source_event_ids_json = ?, updated_at = ?, last_accessed_at = ?
             WHERE id = ?`,
            digestNamespace,
            digest.title,
            digest.content,
            digest.summary,
            tokenCount,
            digest.importance,
            sourceEventIdsJson,
            now,
            now,
            candidateMemId
          );
        } else {
          ctx.sql.exec(
            `INSERT INTO memories (
               id, namespace, memory_type, title, content, summary, source_uri,
               token_count, importance, confidence, metadata_json, source_event_ids_json,
               created_at, updated_at, last_accessed_at
             ) VALUES (?, ?, 'episodic_summary', ?, ?, ?, NULL, ?, ?, 0.7, '{}', ?, ?, ?, ?)`,
            candidateMemId,
            digestNamespace,
            digest.title,
            digest.content,
            digest.summary,
            tokenCount,
            digest.importance,
            sourceEventIdsJson,
            now,
            now,
            now
          );
        }

        logMutation(ctx.sql, {
          memoryId: candidateMemId,
          namespace: digestNamespace,
          memoryType: "episodic_summary",
          operation: "CONSOLIDATE",
          clientId: "consolidation-daemon",
          beforeData: existingMem
            ? {
                title: existingMem.title,
                content: existingMem.content,
                summary: existingMem.summary,
                importance: existingMem.importance,
                sourceEventIdsJson: existingMem.source_event_ids_json ?? "[]"
              }
            : null,
          afterData: {
            title: digest.title,
            content: digest.content,
            summary: digest.summary,
            importance: digest.importance,
            sourceEventIdsJson
          },
          createdAt: now
        });

        if (digest.triples.length > 0) {
          try {
            upsertGraphTriplesSync(
              ctx.sql,
              ctx.config,
              digest.triples,
              candidateMemId,
              digestNamespace
            );
          } catch {
            // Do not abort digest persistence if LLM emitted malformed triples
          }
        }

        ctx.sql.exec(
          "UPDATE episodic_logs SET consolidated = 1 WHERE consolidated = 0 AND log_id IN (SELECT value FROM json_each(?))",
          JSON.stringify(claimedLogIds)
        );

        const runRows = ctx.sql
          .exec<Record<string, SqlStorageValue>>(
            `INSERT INTO consolidation_runs (
               digest_memory_id, events_count, clients_json, log_ids_json,
               digest_title, digest_content, trigger_source, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING run_id`,
            candidateMemId,
            claimedLogIds.length,
            JSON.stringify(clients),
            JSON.stringify(claimedLogIds),
            digest.title,
            digest.content,
            cleanTrigger,
            now
          )
          .toArray();

        return {
          runId: Number(runRows[0].run_id),
          digestMemoryId: candidateMemId,
          eventsProcessed: claimedLogIds.length
        };
      });

      runId = persisted.runId;
      digestMemoryId = persisted.digestMemoryId;
      eventsProcessed = persisted.eventsProcessed;
      if (persisted.digestMemoryId) {
        vectorRecord = {
          id: candidateMemId,
          text: [digest.title, digest.summary ?? "", digest.content].filter(Boolean).join("\n"),
          namespace: digestNamespace,
          category: "episodic_summary",
          importance: digest.importance
        };
      }
      }
    }
  }

    if (vectorRecord) {
      try {
        await upsertMemoryEmbedding(ctx, vectorRecord);
      } catch {
        // Best-effort post-commit vector indexing
      }
    }

    try {
      const auditRes = await auditContradictions(ctx, {
        runId,
        hours: 24
      });
      conflictsDetected = auditRes.conflictsDetected;
    } catch {
      conflictsDetected = 0;
    }

    // Closed-loop consolidation: scan recent failure/negative-feedback outcomes
    // and stage any unflagged cited active memories for L2 re-verification.
    try {
      failureOutcomeAuditsCount = auditFailureOutcomes(ctx, {
        runId,
        hours: 24
      });
      conflictsDetected += failureOutcomeAuditsCount;
    } catch {
      failureOutcomeAuditsCount = 0;
    }

    decayedMemories = runSyncTransaction(ctx, () => {
      refreshEntityPageRankSync(ctx.sql, now);
      return applyTemporalDecaySync(ctx.sql, ctx.config.consolidation.halfLifeDays, now);
    });
  } finally {
    nextAlarmMs = await ensureConsolidationAlarm(ctx);
  }

  return {
    runId,
    eventsProcessed,
    digestMemoryId,
    conflictsDetected,
    failureOutcomeAuditsCount,
    decayedMemories,
    nextAlarmMs
  };
}
