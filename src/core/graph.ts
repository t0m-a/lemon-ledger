import { isProtectedEntity, normalizeNamespace, type CompiledLedgerConfig } from "../config";
import { GRAPH_EXPANSION_SQL, GRAPH_NEIGHBORHOOD_SQL } from "../schema";
import type {
  EntityType,
  GraphNeighborhoodRow,
  GraphTriple,
  GraphTripleInput,
  SearchGraphParams,
  SearchGraphResult
} from "../types";
import { checkPolicy, runSyncTransaction, type CoreContext } from "./storage";

const VALID_ENTITY_TYPES = new Set<EntityType>([
  "device",
  "service",
  "domain",
  "project",
  "concept",
  "person"
]);

function deriveEntityName(entityId: string, explicitName?: string): string {
  const trimmed = explicitName?.trim();
  if (trimmed) {
    return trimmed;
  }
  const colonIdx = entityId.indexOf(":");
  if (colonIdx > 0 && colonIdx < entityId.length - 1) {
    return entityId.slice(colonIdx + 1);
  }
  return entityId;
}

function deriveEntityType(entityId: string, explicitType?: EntityType): EntityType {
  if (explicitType && VALID_ENTITY_TYPES.has(explicitType)) {
    return explicitType;
  }
  const lower = entityId.toLowerCase();
  if (lower.startsWith("device:") || lower.startsWith("node:")) return "device";
  if (lower.startsWith("service:")) return "service";
  if (lower.startsWith("domain:")) return "domain";
  if (lower.startsWith("project:")) return "project";
  if (lower.startsWith("person:") || lower.startsWith("user:")) return "person";
  return "concept";
}

function resolveTripleNamespace(
  sql: SqlStorage,
  config: CompiledLedgerConfig,
  evidenceMemoryId?: string,
  explicitNamespace?: string
): string {
  if (explicitNamespace && explicitNamespace.trim()) {
    return normalizeNamespace(explicitNamespace, config);
  }
  if (evidenceMemoryId && evidenceMemoryId.trim()) {
    const rows = sql
      .exec<Record<string, SqlStorageValue>>(
        "SELECT namespace FROM memories WHERE id = ? LIMIT 1",
        evidenceMemoryId.trim()
      )
      .toArray();
    if (rows.length > 0 && rows[0].namespace !== null) {
      return normalizeNamespace(String(rows[0].namespace), config);
    }
  }
  return config.defaultNamespace;
}

function upsertEntitySync(
  sql: SqlStorage,
  entityId: string,
  namespace: string,
  entityType: EntityType,
  canonicalName: string,
  hasExplicitType: boolean,
  hasExplicitName: boolean,
  nowSeconds: number
): { canonicalName: string; pagerankScore: number } {
  const rows = sql
    .exec<Record<string, SqlStorageValue>>(
      `INSERT INTO entities (entity_id, namespace, entity_type, canonical_name, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(entity_id) DO UPDATE SET
         namespace = CASE
           WHEN entities.namespace = excluded.namespace
           THEN entities.namespace
           ELSE 'global'
         END,
         entity_type = CASE WHEN ? = 1 THEN excluded.entity_type ELSE entities.entity_type END,
         canonical_name = CASE WHEN ? = 1 THEN excluded.canonical_name ELSE entities.canonical_name END,
         updated_at = excluded.updated_at
       RETURNING canonical_name, pagerank_score`,
      entityId,
      namespace,
      entityType,
      canonicalName,
      nowSeconds,
      hasExplicitType ? 1 : 0,
      hasExplicitName ? 1 : 0
    )
    .toArray();

  return {
    canonicalName:
      rows.length > 0 && rows[0].canonical_name !== null
        ? String(rows[0].canonical_name)
        : canonicalName,
    pagerankScore:
      rows.length > 0 && rows[0].pagerank_score !== null
        ? Number(rows[0].pagerank_score)
        : 0.15
  };
}

export function upsertGraphTriplesSync(
  sql: SqlStorage,
  config: CompiledLedgerConfig,
  triples: GraphTripleInput[],
  evidenceMemoryId?: string,
  namespace?: string
): GraphTriple[] {
  if (!Array.isArray(triples) || triples.length === 0) {
    return [];
  }

  const targetNamespace = resolveTripleNamespace(sql, config, evidenceMemoryId, namespace);
  const evidenceId = evidenceMemoryId?.trim() || null;
  const now = Math.floor(Date.now() / 1000);
  const stored: GraphTriple[] = [];

  for (const triple of triples) {
    const subjectId = (triple.subjectId ?? "").trim();
    const objectId = (triple.objectId ?? "").trim();
    const relation = (triple.relation ?? "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "_");

    if (!subjectId || !objectId || !relation) {
      throw new Error("Graph triple requires non-empty subjectId, relation, and objectId");
    }
    if (subjectId.includes("|") || relation.includes("|") || objectId.includes("|")) {
      throw new Error("Graph triple subjectId, relation, and objectId must not contain '|'");
    }

    const subjectName = deriveEntityName(subjectId, triple.subjectName);
    const objectName = deriveEntityName(objectId, triple.objectName);
    const subjectType = deriveEntityType(subjectId, triple.subjectType);
    const objectType = deriveEntityType(objectId, triple.objectType);
    const weight =
      typeof triple.weight === "number" && Number.isFinite(triple.weight)
        ? Math.max(0.01, triple.weight)
        : 1.0;

    const subjectEntity = upsertEntitySync(
      sql,
      subjectId,
      targetNamespace,
      subjectType,
      subjectName,
      Boolean(triple.subjectType && VALID_ENTITY_TYPES.has(triple.subjectType)),
      Boolean(triple.subjectName?.trim()),
      now
    );
    const objectEntity = upsertEntitySync(
      sql,
      objectId,
      targetNamespace,
      objectType,
      objectName,
      Boolean(triple.objectType && VALID_ENTITY_TYPES.has(triple.objectType)),
      Boolean(triple.objectName?.trim()),
      now
    );

    const edgeId = `${subjectId}|${relation}|${objectId}`;
    sql.exec(
      `INSERT INTO edges (
         edge_id, namespace, source_entity, relation, target_entity,
         weight, evidence_memory_id, valid_from, valid_until
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(edge_id) DO UPDATE SET
         namespace = excluded.namespace,
         weight = excluded.weight,
         evidence_memory_id = COALESCE(excluded.evidence_memory_id, edges.evidence_memory_id),
         valid_from = CASE WHEN edges.valid_until IS NULL THEN edges.valid_from ELSE excluded.valid_from END,
         valid_until = NULL`,
      edgeId,
      targetNamespace,
      subjectId,
      relation,
      objectId,
      weight,
      evidenceId,
      now
    );

    stored.push({
      edge_id: edgeId,
      subject_id: subjectId,
      subject_name: subjectEntity.canonicalName,
      relation,
      object_id: objectId,
      object_name: objectEntity.canonicalName,
      graph_salience: (subjectEntity.pagerankScore + objectEntity.pagerankScore) * weight,
      hop_depth: 1,
      evidence_memory_id: evidenceId
    });
  }

  return stored;
}

export async function upsertGraphTriples(
  ctx: CoreContext,
  triples: GraphTripleInput[],
  evidenceMemoryId?: string,
  namespace?: string
): Promise<GraphTriple[]> {
  if (!Array.isArray(triples) || triples.length === 0) {
    return [];
  }

  checkPolicy(
    ctx,
    triples.flatMap((t) => [t.subjectId, t.subjectName, t.relation, t.objectId, t.objectName])
  );

  return runSyncTransaction(ctx, () =>
    upsertGraphTriplesSync(ctx.sql, ctx.config, triples, evidenceMemoryId, namespace)
  );
}

export function retireMemoryLinkedEdges(
  ctx: CoreContext,
  memoryId: string
): { retiredEdges: number; protectedEdgesSkipped: number } {
  const cleanId = memoryId.trim();
  if (!cleanId) {
    return { retiredEdges: 0, protectedEdgesSkipped: 0 };
  }

  const activeEdges = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      `SELECT edge_id, source_entity, target_entity
       FROM edges
       WHERE evidence_memory_id = ?
         AND valid_until IS NULL`,
      cleanId
    )
    .toArray();

  if (activeEdges.length === 0) {
    return { retiredEdges: 0, protectedEdgesSkipped: 0 };
  }

  const now = Math.floor(Date.now() / 1000);
  let retiredEdges = 0;
  let protectedEdgesSkipped = 0;

  for (const row of activeEdges) {
    const edgeId = String(row.edge_id);
    const sourceEntity = String(row.source_entity);
    const targetEntity = String(row.target_entity);

    if (
      isProtectedEntity(sourceEntity, ctx.config) ||
      isProtectedEntity(targetEntity, ctx.config)
    ) {
      protectedEdgesSkipped++;
      continue;
    }

    ctx.sql.exec(
      "UPDATE edges SET valid_until = ? WHERE edge_id = ? AND valid_until IS NULL",
      now,
      edgeId
    );
    retiredEdges++;
  }

  return { retiredEdges, protectedEdgesSkipped };
}

export async function expandGraphSubgraph(
  ctx: CoreContext,
  seedEntityIdsOrTerms: string[],
  maxHops: 1 | 2 = 2,
  namespace?: string,
  seedMemoryIds?: string[],
  limit = 20
): Promise<GraphTriple[]> {
  const terms = Array.from(
    new Set((seedEntityIdsOrTerms ?? []).map((s) => s.trim()).filter(Boolean))
  );
  const memIds = Array.from(
    new Set((seedMemoryIds !== undefined ? seedMemoryIds : terms).map((s) => s.trim()).filter(Boolean))
  );

  if (terms.length === 0 && memIds.length === 0) {
    return [];
  }

  const ns = normalizeNamespace(namespace, ctx.config);
  const hops: 1 | 2 = maxHops === 1 ? 1 : 2;
  const rawLimit = typeof limit === "number" && Number.isFinite(limit) ? limit : 20;
  const cappedLimit = Math.min(100, Math.max(1, Math.trunc(rawLimit)));

  const rows = ctx.sql
    .exec<Record<string, SqlStorageValue>>(
      GRAPH_EXPANSION_SQL,
      JSON.stringify(memIds),
      JSON.stringify(terms),
      ns,
      cappedLimit,
      hops
    )
    .toArray();

  return rows.map((row) => ({
    edge_id: row.edge_id !== null && row.edge_id !== undefined ? String(row.edge_id) : undefined,
    subject_id:
      row.subject_id !== null && row.subject_id !== undefined ? String(row.subject_id) : undefined,
    subject_name: String(row.subject_name ?? ""),
    relation: String(row.relation ?? ""),
    object_id:
      row.object_id !== null && row.object_id !== undefined ? String(row.object_id) : undefined,
    object_name: String(row.object_name ?? ""),
    graph_salience: Number(row.graph_salience ?? 0),
    hop_depth: row.hop_depth !== null && row.hop_depth !== undefined ? Number(row.hop_depth) : undefined,
    evidence_memory_id:
      row.evidence_memory_id !== null && row.evidence_memory_id !== undefined
        ? String(row.evidence_memory_id)
        : null
  }));
}

const LITERAL_SEED_NEIGHBORHOOD_SQL = `WITH seed_entities AS (
    SELECT value AS entity_id FROM json_each(?1)
),
hop1_edges AS (
    SELECT
        e.edge_id,
        e.source_entity,
        e.relation,
        e.target_entity,
        e.weight,
        e.evidence_memory_id,
        e.namespace,
        1 AS hop_depth
    FROM edges e
    WHERE e.valid_until IS NULL
      AND (?3 = 'global' OR e.namespace = ?3 OR e.namespace = 'global')
      AND (
          e.source_entity IN (SELECT entity_id FROM seed_entities)
          OR e.target_entity IN (SELECT entity_id FROM seed_entities)
      )
),
hop1_entities AS (
    SELECT source_entity AS entity_id FROM hop1_edges
    UNION
    SELECT target_entity AS entity_id FROM hop1_edges
),
hop2_edges AS (
    SELECT
        e.edge_id,
        e.source_entity,
        e.relation,
        e.target_entity,
        e.weight,
        e.evidence_memory_id,
        e.namespace,
        2 AS hop_depth
    FROM edges e
    WHERE COALESCE(?5, 2) >= 2
      AND e.valid_until IS NULL
      AND (?3 = 'global' OR e.namespace = ?3 OR e.namespace = 'global')
      AND (
          e.source_entity IN (SELECT entity_id FROM hop1_entities)
          OR e.target_entity IN (SELECT entity_id FROM hop1_entities)
      )
      AND e.edge_id NOT IN (SELECT edge_id FROM hop1_edges)
),
combined_edges AS (
    SELECT * FROM hop1_edges
    UNION ALL
    SELECT * FROM hop2_edges
)
SELECT
    c.edge_id,
    c.source_entity,
    s.canonical_name AS subject_name,
    s.entity_type AS subject_type,
    s.pagerank_score AS subject_pagerank,
    c.relation,
    c.target_entity,
    t.canonical_name AS object_name,
    t.entity_type AS object_type,
    t.pagerank_score AS object_pagerank,
    c.weight,
    c.hop_depth,
    (s.pagerank_score + t.pagerank_score) * c.weight * (CASE WHEN c.hop_depth = 2 THEN 0.55 ELSE 1.0 END) AS graph_salience,
    c.evidence_memory_id,
    c.namespace
FROM combined_edges c
JOIN entities s ON s.entity_id = c.source_entity
JOIN entities t ON t.entity_id = c.target_entity
WHERE (COALESCE(NULLIF(TRIM(?2), ''), '') = '' OR UPPER(c.relation) = UPPER(TRIM(?2)))
ORDER BY graph_salience DESC, c.hop_depth ASC
LIMIT COALESCE(?4, 30)`;

export async function searchGraph(
  ctx: CoreContext,
  params: SearchGraphParams = {}
): Promise<SearchGraphResult> {
  const rawEntities = Array.from(
    new Set((params.entities ?? []).map((e) => e.trim()).filter(Boolean))
  );
  const entities = rawEntities.filter((e) => !/^[%_\s]+$/.test(e));
  const relation = params.relation?.trim() || null;
  const ns = normalizeNamespace(params.namespace, ctx.config);
  const maxHops = params.maxHops === 1 ? 1 : 2;
  const rawLimit =
    typeof params.limit === "number" && Number.isFinite(params.limit) ? params.limit : 30;
  const limit = Math.min(100, Math.max(1, Math.trunc(rawLimit)));

  if (rawEntities.length > 0 && entities.length === 0) {
    return {
      namespace: ns,
      maxHops,
      edgeCount: 0,
      edges: []
    };
  }

  const hasLikeWildcard = entities.length > 0 && entities.some((e) => /[%_]/.test(e));
  let rows: Record<string, SqlStorageValue>[];

  if (hasLikeWildcard) {
    const lowerTerms = entities.map((e) => e.toLowerCase());
    const entityRows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT entity_id, canonical_name
         FROM entities
         WHERE (?1 = 'global' OR namespace = ?1 OR namespace = 'global')`,
        ns
      )
      .toArray();

    const literalSeedIds: string[] = [];
    for (const row of entityRows) {
      const entityId = String(row.entity_id ?? "");
      const canonicalName = String(row.canonical_name ?? "");
      const eidLower = entityId.toLowerCase();
      const cnameLower = canonicalName.toLowerCase();
      if (lowerTerms.some((needle) => eidLower.includes(needle) || cnameLower.includes(needle))) {
        literalSeedIds.push(entityId);
      }
    }

    if (literalSeedIds.length === 0) {
      return {
        namespace: ns,
        maxHops,
        edgeCount: 0,
        edges: []
      };
    }

    rows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        LITERAL_SEED_NEIGHBORHOOD_SQL,
        JSON.stringify(literalSeedIds),
        relation,
        ns,
        limit,
        maxHops
      )
      .toArray();
  } else {
    rows = ctx.sql
      .exec<Record<string, SqlStorageValue>>(
        GRAPH_NEIGHBORHOOD_SQL,
        JSON.stringify(entities),
        relation,
        ns,
        limit,
        maxHops
      )
      .toArray();
  }

  const edges: GraphNeighborhoodRow[] = rows.map((row) => ({
    edge_id: String(row.edge_id ?? ""),
    source_entity: String(row.source_entity ?? ""),
    subject_name: String(row.subject_name ?? ""),
    subject_type: String(row.subject_type ?? ""),
    subject_pagerank: Number(row.subject_pagerank ?? 0.15),
    relation: String(row.relation ?? ""),
    target_entity: String(row.target_entity ?? ""),
    object_name: String(row.object_name ?? ""),
    object_type: String(row.object_type ?? ""),
    object_pagerank: Number(row.object_pagerank ?? 0.15),
    weight: Number(row.weight ?? 1.0),
    hop_depth: Number(row.hop_depth ?? 1),
    graph_salience: Number(row.graph_salience ?? 0),
    evidence_memory_id:
      row.evidence_memory_id !== null && row.evidence_memory_id !== undefined
        ? String(row.evidence_memory_id)
        : null,
    namespace: String(row.namespace ?? ns)
  }));

  return {
    namespace: ns,
    maxHops,
    edgeCount: edges.length,
    edges
  };
}
