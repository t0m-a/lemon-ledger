import { normalizeNamespace, type CompiledLedgerConfig } from "../config";
import {
  fuseArchiveHits,
  loadFederationConfig,
  queryFederatedArchive
} from "../modules/federation";
import { LEXICAL_HYBRID_SQL } from "../schema";
import type {
  ActiveDecisionRow,
  Env,
  GraphTriple,
  HybridRecallParams,
  HybridRecallResult,
  MemoryType,
  RankedCandidate,
  ScoreExplanation
} from "../types";
import { compileLedgerContext } from "./context-compiler";
import { parseSourceEventIdsJson } from "./event-log";
import { expandGraphSubgraph } from "./graph";
import type { CoreContext } from "./storage";

export interface RetrievalContext {
  sql: SqlStorage;
  storage?: DurableObjectStorage;
  env: Env;
  config: CompiledLedgerConfig;
}

interface InternalCandidate {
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
  accessCount: number;
  sourceEventIds: number[];
  sourceTier?: "ledger" | "archive";
  updatedAt: number;
  lexicalRank: number | null;
  vectorRank: number | null;
  vectorScore: number | null;
  archiveFtsRank?: number | null;
  archiveVecRank?: number | null;
}

interface FusedCandidate extends InternalCandidate {
  rrfScore: number;
  effectiveHalfLifeDays: number;
  recencyDecay: number;
  accessBoost: number;
  importanceBoost: number;
  confidenceMultiplier: number;
  preRerankScore: number;
}

const RRF_K = 60;
const LEXICAL_WEIGHT = 1.0;
const VECTOR_WEIGHT = 1.0;
const MAX_FTS_TOKENS = 24;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

async function runAiBinding<TOutput>(
  ai: Ai,
  model: string,
  input: Record<string, unknown>
): Promise<TOutput> {
  const runner = ai as unknown as {
    run(modelName: string, payload: Record<string, unknown>): Promise<TOutput>;
  };
  return runner.run(model, input);
}

function mapMemoryRowToCandidate(
  row: Record<string, SqlStorageValue>,
  lexicalRank: number | null
): InternalCandidate {
  return {
    id: String(row.id),
    namespace: String(row.namespace ?? "global"),
    memoryType: String(row.memory_type ?? "semantic") as MemoryType,
    title: String(row.title ?? ""),
    content: String(row.content ?? ""),
    summary: row.summary !== null && row.summary !== undefined ? String(row.summary) : null,
    sourceUri:
      row.source_uri !== null && row.source_uri !== undefined ? String(row.source_uri) : null,
    tokenCount: Number(row.token_count ?? 0),
    importance: Number(row.importance ?? 0.5),
    confidence: Number(row.confidence ?? 1.0),
    accessCount: Math.max(0, Number(row.access_count ?? 0)),
    sourceEventIds: parseSourceEventIdsJson(
      row.source_event_ids_json !== null && row.source_event_ids_json !== undefined
        ? String(row.source_event_ids_json)
        : null
    ),
    updatedAt: Number(row.updated_at ?? 0),
    lexicalRank,
    vectorRank: null,
    vectorScore: null
  };
}

function hydrateMemoriesByIds(
  sql: SqlStorage,
  ids: string[],
  namespace: string
): Map<string, InternalCandidate> {
  const hydrated = new Map<string, InternalCandidate>();
  if (ids.length === 0) {
    return hydrated;
  }

  // Use json_each(?) so hydration always uses 3 bound parameters regardless of batch size
  // (stays safely below Cloudflare Durable Object SQLite's 100-parameter hard limit).
  const BATCH_SIZE = 200;
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    const rows = sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT id, namespace, memory_type, title, content, summary, source_uri,
                token_count, importance, confidence, access_count, source_event_ids_json, updated_at
         FROM memories
         WHERE id IN (SELECT value FROM json_each(?))
           AND superseded_by IS NULL
           AND (? = 'global' OR namespace = ? OR namespace = 'global')`,
        JSON.stringify(batch),
        namespace,
        namespace
      )
      .toArray();

    for (const row of rows) {
      const candidate = mapMemoryRowToCandidate(row, null);
      hydrated.set(candidate.id, candidate);
    }
  }

  return hydrated;
}

function extractSeedTerms(query: string): string[] {
  const trimmed = query.trim().normalize("NFC");
  if (!trimmed) {
    return [];
  }
  const slugMatches = (trimmed.match(/[a-z0-9._-]+:[a-z0-9._/-]+/gi) ?? []).map((s) =>
    s.replace(/[.,;:!?)\]}'"]+$/g, "")
  );
  const wordMatches = trimmed.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const seen = new Set<string>();
  const terms: string[] = [];

  for (const raw of [trimmed, ...slugMatches, ...wordMatches]) {
    const clean = raw.normalize("NFC").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(clean);
    if (terms.length >= 32) break;
  }

  return terms;
}

export function buildSafeFts5Query(rawQuery: string): string {
  if (typeof rawQuery !== "string" || !rawQuery.trim()) {
    return "";
  }
  const normalized = rawQuery.normalize("NFC");
  const matches = normalized.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  if (matches.length === 0) {
    return "";
  }

  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of matches) {
    const clean = token.normalize("NFC").replace(/"/g, "").trim();
    if (!clean || !/[\p{L}\p{N}]/u.test(clean)) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    tokens.push(clean);
    if (tokens.length >= MAX_FTS_TOKENS) break;
  }

  if (tokens.length === 0) {
    return "";
  }
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

export function computeRecencyDecay(
  createdOrAccessedIso: string | number,
  halfLifeDays: number,
  nowMs = Date.now()
): number {
  if (!Number.isFinite(halfLifeDays) || halfLifeDays <= 0 || !Number.isFinite(nowMs)) {
    return 1.0;
  }

  let tsMs = Number.NaN;
  if (typeof createdOrAccessedIso === "number") {
    if (Number.isFinite(createdOrAccessedIso)) {
      tsMs =
        createdOrAccessedIso < 1e12 ? createdOrAccessedIso * 1000 : createdOrAccessedIso;
    }
  } else if (typeof createdOrAccessedIso === "string") {
    const trimmed = createdOrAccessedIso.trim();
    if (trimmed) {
      if (/^\d+(\.\d+)?$/.test(trimmed)) {
        const numeric = Number(trimmed);
        if (Number.isFinite(numeric)) {
          tsMs = numeric < 1e12 ? numeric * 1000 : numeric;
        }
      } else {
        tsMs = Date.parse(trimmed);
      }
    }
  }

  if (!Number.isFinite(tsMs)) {
    return 1.0;
  }

  const ageDays = Math.max(0, (nowMs - tsMs) / 86_400_000);
  return Math.exp((-Math.LN2 * ageDays) / halfLifeDays);
}

export async function retrieveHybridCandidates(
  ctx: CoreContext | RetrievalContext,
  params: HybridRecallParams
): Promise<{
  candidates: RankedCandidate[];
  lexicalCount: number;
  vectorCount: number;
  reranked: boolean;
  graphTriples: GraphTriple[];
  federated: boolean;
  archiveFtsCount: number;
  archiveVecCount: number;
}> {
  const query = typeof params.query === "string" ? params.query : "";
  const namespace = normalizeNamespace(params.namespace, ctx.config);
  const rawTopK =
    typeof params.topK === "number" && Number.isFinite(params.topK) ? params.topK : 10;
  const topK = Math.min(50, Math.max(1, Math.trunc(rawTopK)));
  const poolLimit = Math.min(250, Math.max(topK * 3, 25));
  const halfLifeDays =
    typeof params.halfLifeDays === "number" && Number.isFinite(params.halfLifeDays)
      ? Math.max(1, params.halfLifeDays)
      : ctx.config.consolidation.halfLifeDays;
  const minConfidence =
    typeof params.minConfidence === "number" && Number.isFinite(params.minConfidence)
      ? clamp01(params.minConfidence)
      : 0;
  const explain = params.explain === true;
  const readOnly = params.readOnly === true;
  const nowMs = Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);

  const candidateMap = new Map<string, InternalCandidate>();
  let lexicalCount = 0;

  const ftsQuery = buildSafeFts5Query(query);
  if (ftsQuery) {
    try {
      const lexicalRows = ctx.sql
        .exec<Record<string, SqlStorageValue>>(
          LEXICAL_HYBRID_SQL,
          ftsQuery,
          namespace,
          nowSeconds,
          halfLifeDays * 86_400,
          poolLimit
        )
        .toArray();

      lexicalCount = lexicalRows.length;
      for (let i = 0; i < lexicalRows.length; i++) {
        const row = lexicalRows[i];
        const rank =
          row.lexical_rank !== null && row.lexical_rank !== undefined
            ? Number(row.lexical_rank)
            : i + 1;
        const candidate = mapMemoryRowToCandidate(row, rank);
        candidateMap.set(candidate.id, candidate);
      }
    } catch {
      lexicalCount = 0;
    }
  }

  let vectorCount = 0;
  let primaryQueryVec: number[] | null = null;
  const primaryEmbeddingModel = ctx.env.EMBEDDING_MODEL?.trim() || "@cf/baai/bge-m3";
  const trimmedQuery = query.trim();
  if (trimmedQuery && ctx.env.AI && ctx.env.VECTOR_INDEX) {
    try {
      const embedRes = await runAiBinding<{ data?: number[][] }>(ctx.env.AI, primaryEmbeddingModel, {
        text: [trimmedQuery]
      });
      const queryVec = embedRes?.data?.[0];

      if (Array.isArray(queryVec) && queryVec.length > 0) {
        primaryQueryVec = queryVec;
        let rawMatches: Array<{ id: string; score: number }> = [];

        // Cloudflare Vectorize caps topK at 50 when returning metadata (100 with returnMetadata: "none").
        // Retrieval only needs match IDs and scores (hydration reads full rows from DO SQLite).
        const vectorTopK = Math.min(50, poolLimit);

        if (namespace === "global") {
          const vecRes = await ctx.env.VECTOR_INDEX.query(queryVec, {
            topK: vectorTopK,
            returnMetadata: "none"
          });
          rawMatches = (vecRes.matches ?? []).map((m) => ({
            id: m.id,
            score: Number(m.score ?? 0)
          }));
        } else {
          const [nsRes, globalRes] = await Promise.all([
            ctx.env.VECTOR_INDEX.query(queryVec, {
              topK: vectorTopK,
              namespace,
              returnMetadata: "none"
            }),
            ctx.env.VECTOR_INDEX.query(queryVec, {
              topK: vectorTopK,
              namespace: "global",
              returnMetadata: "none"
            })
          ]);
          const merged = new Map<string, number>();
          for (const m of [...(nsRes.matches ?? []), ...(globalRes.matches ?? [])]) {
            const score = Number(m.score ?? 0);
            const prev = merged.get(m.id);
            if (prev === undefined || score > prev) {
              merged.set(m.id, score);
            }
          }
          rawMatches = Array.from(merged.entries())
            .map(([id, score]) => ({ id, score }))
            .sort((a, b) => b.score - a.score)
            .slice(0, poolLimit);
        }

        const missingIds = rawMatches
          .map((m) => m.id)
          .filter((id) => !candidateMap.has(id));
        const hydratedMap = hydrateMemoriesByIds(ctx.sql, missingIds, namespace);

        let validRank = 0;
        for (const match of rawMatches) {
          const existing = candidateMap.get(match.id);
          if (existing) {
            validRank++;
            existing.vectorRank = validRank;
            existing.vectorScore = match.score;
          } else {
            const hydrated = hydratedMap.get(match.id);
            if (hydrated) {
              validRank++;
              hydrated.vectorRank = validRank;
              hydrated.vectorScore = match.score;
              candidateMap.set(hydrated.id, hydrated);
            }
          }
        }
        vectorCount = validRank;
      }
    } catch {
      vectorCount = 0;
    }
  }

  const fused: FusedCandidate[] = [];
  for (const c of candidateMap.values()) {
    if (c.confidence < minConfidence) {
      continue;
    }
    const rrfScore =
      (c.lexicalRank !== null ? LEXICAL_WEIGHT / (RRF_K + c.lexicalRank) : 0) +
      (c.vectorRank !== null ? VECTOR_WEIGHT / (RRF_K + c.vectorRank) : 0);
    const safeAccessCount = Math.max(0, Number.isFinite(c.accessCount) ? c.accessCount : 0);
    const accessBoost = 1 + 0.08 * Math.log(1 + Math.min(safeAccessCount, 50));
    const effectiveHalfLifeDays = Math.min(
      730,
      Math.max(1, halfLifeDays * (1 + 0.15 * Math.log(1 + safeAccessCount)))
    );
    const recencyDecay = computeRecencyDecay(c.updatedAt, effectiveHalfLifeDays, nowMs);
    const importanceBoost = 1 + 0.5 * clamp01(c.importance);
    const confidenceMultiplier = clamp01(c.confidence);
    const preRerankScore =
      rrfScore * recencyDecay * accessBoost * importanceBoost * confidenceMultiplier;

    fused.push({
      ...c,
      rrfScore,
      effectiveHalfLifeDays,
      recencyDecay,
      accessBoost,
      importanceBoost,
      confidenceMultiplier,
      preRerankScore
    });
  }

  // Opt-in Tier-2 Archive Federation (Channels 3 & 4: D1 FTS5 + secondary Vectorize)
  let federated = false;
  let archiveFtsCount = 0;
  let archiveVecCount = 0;
  const federationConfig = loadFederationConfig(ctx.env);
  if (
    federationConfig.enabled &&
    (federationConfig.archiveDbEnabled || federationConfig.archiveVectorEnabled) &&
    (ftsQuery || trimmedQuery)
  ) {
    const archiveRes = await queryFederatedArchive(ctx.env, {
      query: trimmedQuery,
      ftsQuery,
      namespace,
      primaryQueryVector: primaryQueryVec,
      primaryEmbeddingModel
    });
    federated = archiveRes.queriedFts || archiveRes.queriedVec;
    archiveFtsCount = archiveRes.ftsHits.length;
    archiveVecCount = archiveRes.vecHits.length;

    const archiveFused = fuseArchiveHits(archiveRes.ftsHits, archiveRes.vecHits, federationConfig);
    const primaryIds = new Set(fused.map((item) => item.id));
    for (const a of archiveFused) {
      // F16: Prevent duplicate candidate/XML IDs if a DO memory already uses an `archive:` ID
      if (primaryIds.has(a.id)) {
        continue;
      }
      if (a.confidence < minConfidence) {
        continue;
      }
      const recencyDecay = computeRecencyDecay(a.updatedAt, halfLifeDays, nowMs);
      const accessBoost = 1.0;
      const importanceBoost = 1 + 0.5 * clamp01(a.importance);
      const confidenceMultiplier = clamp01(a.confidence);
      const preRerankScore =
        a.rrfScore * recencyDecay * accessBoost * importanceBoost * confidenceMultiplier;

      fused.push({
        id: a.id,
        namespace: a.namespace,
        memoryType: a.memoryType,
        title: a.title,
        content: a.content,
        summary: a.summary,
        sourceUri: a.sourceUri,
        tokenCount: a.tokenCount,
        importance: a.importance,
        confidence: a.confidence,
        accessCount: 0,
        sourceEventIds: [],
        sourceTier: "archive",
        updatedAt: a.updatedAt,
        lexicalRank: null,
        vectorRank: null,
        vectorScore: a.vectorScore,
        archiveFtsRank: a.archiveFtsRank,
        archiveVecRank: a.archiveVecRank,
        rrfScore: a.rrfScore,
        effectiveHalfLifeDays: halfLifeDays,
        recencyDecay,
        accessBoost,
        importanceBoost,
        confidenceMultiplier,
        preRerankScore
      });
    }
  }

  fused.sort((a, b) => {
    if (b.preRerankScore !== a.preRerankScore) {
      return b.preRerankScore - a.preRerankScore;
    }
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }
    return a.id.localeCompare(b.id);
  });

  const rerankPool = fused.slice(0, Math.min(fused.length, Math.max(topK * 2, 20)));
  const rerankScores = new Map<number, number>();
  let reranked = false;

  if (rerankPool.length > 0 && trimmedQuery && ctx.env.AI) {
    try {
      const rerankerModel = ctx.env.RERANKER_MODEL?.trim() || "@cf/baai/bge-reranker-base";
      const contexts = rerankPool.map((c) => ({
        text: [c.title, c.summary, c.content].filter(Boolean).join("\n").slice(0, 2000)
      }));
      const rerankRes = await runAiBinding<{
        response?: Array<{ id?: number; score?: number }>;
      }>(ctx.env.AI, rerankerModel, {
        query: trimmedQuery,
        contexts
      });

      if (Array.isArray(rerankRes?.response) && rerankRes.response.length > 0) {
        for (const item of rerankRes.response) {
          if (
            typeof item.id === "number" &&
            Number.isInteger(item.id) &&
            item.id >= 0 &&
            item.id < rerankPool.length &&
            typeof item.score === "number" &&
            Number.isFinite(item.score)
          ) {
            rerankScores.set(item.id, Math.max(0, item.score));
          }
        }
        if (rerankScores.size > 0) {
          reranked = true;
        }
      }
    } catch {
      rerankScores.clear();
      reranked = false;
    }
  }

  const ranked: RankedCandidate[] = fused.map((c, idx) => {
    const rerankScore = reranked ? (rerankScores.get(idx) ?? null) : null;
    const baseRelevance =
      rerankScore !== null
        ? 0.8 * rerankScore + 0.2 * Math.min(1, c.rrfScore * 30)
        : c.rrfScore;
    const finalScore =
      baseRelevance * c.recencyDecay * c.accessBoost * c.importanceBoost * c.confidenceMultiplier;

    const candidate: RankedCandidate = {
      id: c.id,
      namespace: c.namespace,
      memoryType: c.memoryType,
      title: c.title,
      content: c.content,
      summary: c.summary,
      sourceUri: c.sourceUri,
      tokenCount: c.tokenCount,
      importance: c.importance,
      confidence: c.confidence,
      accessCount: c.accessCount,
      ...(c.sourceEventIds.length > 0 ? { sourceEventIds: c.sourceEventIds } : {}),
      ...(c.sourceTier === "archive" ? { sourceTier: "archive" as const } : {}),
      updatedAt: c.updatedAt,
      score: finalScore
    };

    if (explain) {
      const explanation: ScoreExplanation = {
        lexicalRank: c.lexicalRank,
        vectorRank: c.vectorRank,
        vectorScore: c.vectorScore,
        ...(c.archiveFtsRank !== undefined ? { archiveFtsRank: c.archiveFtsRank } : {}),
        ...(c.archiveVecRank !== undefined ? { archiveVecRank: c.archiveVecRank } : {}),
        rrfScore: c.rrfScore,
        rerankScore,
        recencyDecay: c.recencyDecay,
        effectiveHalfLifeDays: c.effectiveHalfLifeDays,
        accessCount: c.accessCount,
        accessBoost: c.accessBoost,
        importanceBoost: c.importanceBoost,
        confidenceMultiplier: c.confidenceMultiplier,
        finalScore
      };
      candidate.explanation = explanation;
    }

    return candidate;
  });

  ranked.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt;
    }
    return a.id.localeCompare(b.id);
  });

  const topCandidates = ranked.slice(0, topK);

  if (!readOnly && topCandidates.length > 0) {
    const ids = topCandidates.filter((c) => c.sourceTier !== "archive").map((c) => c.id);
    const BATCH_SIZE = 200;
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const batch = ids.slice(i, i + BATCH_SIZE);
      const placeholders = batch.map(() => "?").join(", ");
      ctx.sql.exec(
        `UPDATE memories
         SET access_count = access_count + 1,
             last_accessed_at = ?
         WHERE id IN (${placeholders})`,
        nowSeconds,
        ...batch
      );
    }
  }

  let graphTriples: GraphTriple[] = [];
  if (params.maxHops !== 0) {
    const effectiveHops: 1 | 2 = params.maxHops === 1 ? 1 : 2;
    const seedTerms = extractSeedTerms(query);
    const seedMemoryIds = topCandidates
      .filter((c) => c.sourceTier !== "archive")
      .map((c) => c.id);
    if (seedTerms.length > 0 || seedMemoryIds.length > 0) {
      try {
        graphTriples = await expandGraphSubgraph(
          ctx as CoreContext,
          seedTerms,
          effectiveHops,
          namespace,
          seedMemoryIds,
          20
        );
      } catch {
        graphTriples = [];
      }
    }
  }

  return {
    candidates: topCandidates,
    lexicalCount,
    vectorCount,
    reranked,
    graphTriples,
    federated,
    archiveFtsCount,
    archiveVecCount
  };
}

export async function hybridRecall(
  ctx: CoreContext | RetrievalContext,
  params: HybridRecallParams
): Promise<HybridRecallResult> {
  const startMs = Date.now();
  const namespace = normalizeNamespace(params.namespace, ctx.config);
  const rawTokenBudget =
    typeof params.tokenBudget === "number" && Number.isFinite(params.tokenBudget)
      ? params.tokenBudget
      : 4000;
  const tokenBudget = Math.max(0, Math.trunc(rawTokenBudget));
  const packingOrder = params.packingOrder === "descending" ? "descending" : "u_shaped";

  const {
    candidates,
    lexicalCount,
    vectorCount,
    reranked,
    graphTriples,
    federated,
    archiveFtsCount,
    archiveVecCount
  } = await retrieveHybridCandidates(ctx, params);

  let activeDecisions: ActiveDecisionRow[] = [];
  try {
    const decisionRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT decision_id, namespace, title, decision, rationale, status, superseded_by, source_event_ids_json, created_at
         FROM decisions
         WHERE status = 'active'
           AND (? = 'global' OR namespace = ? OR namespace = 'global')
         ORDER BY created_at DESC
         LIMIT 25`,
        namespace,
        namespace
      )
      .toArray();

    activeDecisions = decisionRows.map((row) => ({
      decision_id: String(row.decision_id),
      namespace: String(row.namespace ?? "global"),
      title: String(row.title ?? ""),
      decision: String(row.decision ?? ""),
      rationale: String(row.rationale ?? ""),
      status: String(row.status ?? "active") as ActiveDecisionRow["status"],
      superseded_by:
        row.superseded_by !== null && row.superseded_by !== undefined
          ? String(row.superseded_by)
          : null,
      source_event_ids_json: String(row.source_event_ids_json ?? "[]"),
      created_at: Number(row.created_at ?? 0)
    }));
  } catch {
    activeDecisions = [];
  }

  const compiled = compileLedgerContext({
    query: params.query ?? "",
    namespace,
    memories: candidates,
    graphTriples,
    activeDecisions,
    tokenBudget,
    packingOrder
  });

  return {
    query: params.query ?? "",
    namespace,
    contextXml: compiled.contextXml,
    tokenBudget,
    estimatedTokens: compiled.estimatedTokens,
    memories: compiled.includedMemories,
    graphTriples: compiled.includedTriples,
    activeDecisions: compiled.includedDecisions,
    telemetry: {
      lexicalCount,
      vectorCount,
      reranked,
      packingOrder,
      latencyMs: Math.max(0, Date.now() - startMs),
      ...(federated
        ? {
            federated: true,
            archiveFtsCount,
            archiveVecCount
          }
        : { federated: false })
    }
  };
}
