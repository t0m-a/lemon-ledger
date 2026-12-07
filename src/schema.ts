/**
 * Embedded Durable Object SQLite Schema for Lemon Ledger v0.1.
 * Co-locates semantic memories, FTS5 BM25 lexical index, temporal Knowledge Graph,
 * immutable ADRs, episodic session logs, mutation audit diffs, nocturnal consolidation runs,
 * semantic contradiction triage, task outcomes, memory validations, and async queue jobs.
 */

export const SCHEMA_DDL = `
-- 1. Core Semantic & Procedural Memory Chunks
CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    namespace TEXT NOT NULL DEFAULT 'global',
    memory_type TEXT NOT NULL DEFAULT 'semantic', -- 'semantic' | 'procedural' | 'episodic_summary'
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    summary TEXT,
    source_uri TEXT,
    token_count INTEGER NOT NULL DEFAULT 0,
    importance REAL NOT NULL DEFAULT 0.5,
    confidence REAL NOT NULL DEFAULT 1.0,
    access_count INTEGER NOT NULL DEFAULT 0,
    validated_count INTEGER NOT NULL DEFAULT 0,
    invalidated_count INTEGER NOT NULL DEFAULT 0,
    last_validated_at INTEGER,
    superseded_by TEXT REFERENCES memories(id),
    metadata_json TEXT NOT NULL DEFAULT '{}',
    source_event_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    last_accessed_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_memories_ns_active
    ON memories(namespace, superseded_by, updated_at DESC);

-- 2. FTS5 Virtual Table for BM25 Lexical & Exact Identifier Search
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    id UNINDEXED,
    namespace UNINDEXED,
    title,
    content,
    summary,
    tokenize='porter unicode61 remove_diacritics 2'
);

-- Synchronization Triggers: Keep memories_fts strictly aligned with active memories
CREATE TRIGGER IF NOT EXISTS trg_memories_ai AFTER INSERT ON memories
WHEN NEW.superseded_by IS NULL
BEGIN
    INSERT INTO memories_fts(rowid, id, namespace, title, content, summary)
    VALUES (NEW.rowid, NEW.id, NEW.namespace, NEW.title, NEW.content, COALESCE(NEW.summary, ''));
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_ad AFTER DELETE ON memories
BEGIN
    DELETE FROM memories_fts WHERE rowid = OLD.rowid;
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_au AFTER UPDATE ON memories
BEGIN
    DELETE FROM memories_fts WHERE rowid = OLD.rowid;
    INSERT INTO memories_fts(rowid, id, namespace, title, content, summary)
    SELECT NEW.rowid, NEW.id, NEW.namespace, NEW.title, NEW.content, COALESCE(NEW.summary, '')
    WHERE NEW.superseded_by IS NULL;
END;

-- 3. Knowledge Graph Entities (Nodes)
CREATE TABLE IF NOT EXISTS entities (
    entity_id TEXT PRIMARY KEY,
    namespace TEXT NOT NULL DEFAULT 'global',
    entity_type TEXT NOT NULL,                    -- 'device' | 'service' | 'domain' | 'project' | 'concept' | 'person'
    canonical_name TEXT NOT NULL,
    description TEXT,
    pagerank_score REAL NOT NULL DEFAULT 0.15,
    attributes_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_entities_ns_type ON entities(namespace, entity_type);

-- 4. Knowledge Graph Relations (Directed Weighted Edges with Temporal Validity)
CREATE TABLE IF NOT EXISTS edges (
    edge_id TEXT PRIMARY KEY,                     -- Deterministic: source_entity || '|' || relation || '|' || target_entity
    namespace TEXT NOT NULL DEFAULT 'global',
    source_entity TEXT NOT NULL REFERENCES entities(entity_id) ON DELETE CASCADE,
    relation TEXT NOT NULL,                       -- e.g., 'ROUTES_TO', 'RUNS_ON', 'GOVERNED_BY', 'DEPENDS_ON'
    target_entity TEXT NOT NULL REFERENCES entities(entity_id) ON DELETE CASCADE,
    weight REAL NOT NULL DEFAULT 1.0,
    evidence_memory_id TEXT REFERENCES memories(id) ON DELETE SET NULL,
    valid_from INTEGER NOT NULL DEFAULT (unixepoch()),
    valid_until INTEGER                           -- NULL = currently valid; timestamp = historical/superseded
);

CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(namespace, source_entity, valid_until);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(namespace, target_entity, valid_until);
CREATE INDEX IF NOT EXISTS idx_edges_evidence ON edges(evidence_memory_id);

-- 5. Architecture Decision Records (ADRs) for Deterministic Rule Enforcement
CREATE TABLE IF NOT EXISTS decisions (
    decision_id TEXT PRIMARY KEY,
    namespace TEXT NOT NULL DEFAULT 'global',
    title TEXT NOT NULL,
    decision TEXT NOT NULL,
    rationale TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',        -- 'active' | 'superseded' | 'deprecated'
    superseded_by TEXT REFERENCES decisions(decision_id),
    source_event_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_decisions_ns_status
    ON decisions(namespace, status, created_at DESC);

-- 6. Episodic Session Logs (Buffer for Nocturnal Alarm Consolidation)
CREATE TABLE IF NOT EXISTS episodic_logs (
    log_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload TEXT NOT NULL,
    consolidated INTEGER NOT NULL DEFAULT 0,      -- 0 = pending sleep cycle; 1 = consolidated
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_episodic_unconsolidated
    ON episodic_logs(consolidated, created_at ASC);

-- 6b. FTS5 Virtual Table for Tier-2 Immutable Event Store (L2 Read-Only Drill-Down)
CREATE VIRTUAL TABLE IF NOT EXISTS episodic_logs_fts USING fts5(
    log_id UNINDEXED,
    session_id,
    client_id,
    event_type,
    payload,
    tokenize='porter unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS trg_episodic_logs_ai AFTER INSERT ON episodic_logs
BEGIN
    INSERT INTO episodic_logs_fts(rowid, log_id, session_id, client_id, event_type, payload)
    VALUES (NEW.log_id, NEW.log_id, NEW.session_id, NEW.client_id, NEW.event_type, NEW.payload);
END;

CREATE TRIGGER IF NOT EXISTS trg_episodic_logs_ad AFTER DELETE ON episodic_logs
BEGIN
    DELETE FROM episodic_logs_fts WHERE rowid = OLD.log_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_episodic_logs_au AFTER UPDATE ON episodic_logs
BEGIN
    DELETE FROM episodic_logs_fts WHERE rowid = OLD.log_id;
    INSERT INTO episodic_logs_fts(rowid, log_id, session_id, client_id, event_type, payload)
    VALUES (NEW.log_id, NEW.log_id, NEW.session_id, NEW.client_id, NEW.event_type, NEW.payload);
END;

-- 7. Memory Mutation Audit Trail (Before/After Diffs, Client Attribution & Atomic Rollback)
CREATE TABLE IF NOT EXISTS memory_mutations (
    mutation_id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT NOT NULL,
    namespace TEXT NOT NULL DEFAULT 'global',
    memory_type TEXT NOT NULL DEFAULT 'semantic',
    operation TEXT NOT NULL,                      -- 'INSERT' | 'UPDATE' | 'DELETE' | 'CONSOLIDATE' | 'ROLLBACK'
    client_id TEXT NOT NULL DEFAULT 'mcp-client',
    old_title TEXT,
    old_content TEXT,
    old_summary TEXT,
    old_importance REAL,
    old_source_event_ids_json TEXT,
    old_namespace TEXT,
    old_memory_type TEXT,
    old_metadata_json TEXT,
    old_source_uri TEXT,
    new_title TEXT,
    new_content TEXT,
    new_summary TEXT,
    new_importance REAL,
    new_source_event_ids_json TEXT,
    source_uri TEXT,
    rolled_back INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_mutations_created
    ON memory_mutations(created_at DESC, namespace, operation);
CREATE INDEX IF NOT EXISTS idx_mutations_memory
    ON memory_mutations(memory_id, mutation_id DESC);

-- 8. Nocturnal Consolidation Execution Runs
CREATE TABLE IF NOT EXISTS consolidation_runs (
    run_id INTEGER PRIMARY KEY AUTOINCREMENT,
    digest_memory_id TEXT,
    events_count INTEGER NOT NULL DEFAULT 0,
    clients_json TEXT NOT NULL DEFAULT '[]',
    log_ids_json TEXT NOT NULL DEFAULT '[]',
    digest_title TEXT,
    digest_content TEXT,
    trigger_source TEXT NOT NULL DEFAULT 'alarm',
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_consolidation_runs_created
    ON consolidation_runs(created_at DESC);

-- 9. Semantic Contradiction Triage Queue
CREATE TABLE IF NOT EXISTS memory_conflicts (
    conflict_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER,
    namespace TEXT NOT NULL DEFAULT 'global',
    conflict_type TEXT NOT NULL DEFAULT 'semantic_contradiction', -- 'semantic_contradiction' | 'triple_conflict' | 'adr_drift' | 'outcome_failure_audit'
    severity TEXT NOT NULL DEFAULT 'medium',      -- 'low' | 'medium' | 'high'
    existing_memory_id TEXT,
    existing_title TEXT,
    existing_snippet TEXT,
    existing_edge_id TEXT,
    existing_decision_id TEXT,
    new_memory_id TEXT,
    new_title TEXT,
    new_snippet TEXT,
    new_edge_id TEXT,
    reason TEXT NOT NULL,
    suggested_action TEXT NOT NULL DEFAULT 'supersede', -- 'keep' | 'supersede' | 'merge' | 'dismiss'
    merged_content_proposal TEXT,
    status TEXT NOT NULL DEFAULT 'pending',       -- 'pending' | 'resolved'
    resolution_action TEXT,                       -- 'keep' | 'supersede' | 'merge' | 'dismiss'
    resolved_by TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_conflicts_status_created
    ON memory_conflicts(status, created_at DESC, namespace);

-- 10. Task Outcomes & Behavioral Feedback Ledger
CREATE TABLE IF NOT EXISTS outcomes (
    outcome_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    namespace TEXT NOT NULL DEFAULT 'global',
    task_type TEXT NOT NULL,
    query TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('success', 'partial', 'failure', 'abandoned')),
    result_summary TEXT NOT NULL,
    failed_attempts TEXT,
    cited_memory_ids_json TEXT NOT NULL DEFAULT '[]',
    verifier TEXT,
    evidence_uri TEXT,
    operator_feedback INTEGER,
    client_id TEXT NOT NULL DEFAULT 'mcp-client',
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_outcomes_ns_status
    ON outcomes(namespace, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outcomes_session
    ON outcomes(session_id, created_at DESC);

-- 11. Evidence-Backed Memory Validation Log
CREATE TABLE IF NOT EXISTS memory_validations (
    validation_id INTEGER PRIMARY KEY AUTOINCREMENT,
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    verdict TEXT NOT NULL CHECK (verdict IN ('confirmed', 'weakened', 'invalid')),
    previous_confidence REAL,
    new_confidence REAL,
    evidence_uri TEXT,
    notes TEXT,
    client_id TEXT NOT NULL DEFAULT 'mcp-validate',
    observed_at INTEGER NOT NULL DEFAULT (unixepoch()),
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_validations_memory
    ON memory_validations(memory_id, created_at DESC);

-- 12. Asynchronous Queue Job Status Ledger (Queue-backed with sync fallback)
CREATE TABLE IF NOT EXISTS async_jobs (
    job_id TEXT PRIMARY KEY,
    job_type TEXT NOT NULL,
    status TEXT NOT NULL,
    payload_json TEXT,
    result_json TEXT,
    error TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_async_jobs_status_updated
    ON async_jobs(status, updated_at DESC);
`;

/**
 * SQL Query 1: Lexical BM25 + Temporal Decay + Importance Scoring.
 * Parameters:
 *   ?1 = FTS5 match expression (e.g., '"cloudflare" OR "durable" OR "sqlite"')
 *   ?2 = namespace ('global' or specific project namespace)
 *   ?3 = current unix timestamp (seconds)
 *   ?4 = half_life_seconds (e.g., 2592000 for 30-day decay)
 *   ?5 = limit (e.g., 25)
 */
export const LEXICAL_HYBRID_SQL = `
WITH fts_matches AS MATERIALIZED (
    SELECT
        rowid,
        (-1.0 * bm25(memories_fts, 0.0, 0.0, 10.0, 1.0, 5.0)) AS raw_bm25
    FROM memories_fts
    WHERE memories_fts MATCH ?1
      AND (?2 = 'global' OR namespace = ?2 OR namespace = 'global')
    ORDER BY raw_bm25 DESC
    LIMIT 250
)
SELECT
    m.id,
    m.namespace,
    m.memory_type,
    m.title,
    m.content,
    m.summary,
    m.source_uri,
    m.token_count,
    m.importance,
    m.confidence,
    m.access_count,
    m.validated_count,
    m.invalidated_count,
    m.last_validated_at,
    m.source_event_ids_json,
    m.updated_at,
    f.raw_bm25,
    EXP(-0.693147 * MAX(0, (?3 - m.updated_at)) / ?4) AS recency_decay,
    ROW_NUMBER() OVER (ORDER BY f.raw_bm25 DESC) AS lexical_rank
FROM fts_matches f
JOIN memories m ON m.rowid = f.rowid
WHERE (?2 = 'global' OR m.namespace = ?2 OR m.namespace = 'global')
  AND m.superseded_by IS NULL
ORDER BY lexical_rank ASC
LIMIT ?5;
`;

/**
 * SQL Query 2: 1-Hop & 2-Hop Knowledge Graph Subgraph Expansion.
 * Parameters:
 *   ?1 = JSON array of seed memory IDs (e.g., '["mem_1","mem_2"]')
 *   ?2 = JSON array of matched entity slugs or terms (e.g., '["service:api","node:edge-1"]')
 *   ?3 = namespace
 *   ?4 = max triples to return (e.g., 20)
 *   ?5 = optional maxHops (1 or 2, defaults to 2 via COALESCE)
 */
export const GRAPH_EXPANSION_SQL = `
WITH seed_entities AS (
    SELECT DISTINCT source_entity AS entity_id
    FROM edges
    WHERE evidence_memory_id IN (SELECT value FROM json_each(?1))
      AND valid_until IS NULL
    UNION
    SELECT DISTINCT target_entity AS entity_id
    FROM edges
    WHERE evidence_memory_id IN (SELECT value FROM json_each(?1))
      AND valid_until IS NULL
    UNION
    SELECT entity_id
    FROM entities
    WHERE entity_id IN (SELECT value FROM json_each(?2))
       OR LOWER(canonical_name) IN (SELECT LOWER(value) FROM json_each(?2))
),
hop1_edges AS (
    SELECT
        e.edge_id,
        e.source_entity,
        e.relation,
        e.target_entity,
        e.weight,
        e.evidence_memory_id,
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
    s.canonical_name AS subject_name,
    c.source_entity AS subject_id,
    c.relation,
    t.canonical_name AS object_name,
    c.target_entity AS object_id,
    c.weight,
    c.hop_depth,
    (s.pagerank_score + t.pagerank_score) * c.weight * (CASE WHEN c.hop_depth = 2 THEN 0.55 ELSE 1.0 END) AS graph_salience,
    c.evidence_memory_id
FROM combined_edges c
JOIN entities s ON s.entity_id = c.source_entity
JOIN entities t ON t.entity_id = c.target_entity
ORDER BY graph_salience DESC, c.hop_depth ASC
LIMIT ?4;
`;

/**
 * SQL Query 3: Direct Knowledge Graph Neighborhood Lookup (for search_graph).
 * Parameters:
 *   ?1 = JSON array of entity slugs or search terms ('[]' lists top edges)
 *   ?2 = optional relation filter string (null or '' for all relations)
 *   ?3 = namespace ('global' or specific namespace)
 *   ?4 = max edges to return (defaults to 30 via COALESCE)
 *   ?5 = maxHops (1 or 2, defaults to 2 via COALESCE)
 */
export const GRAPH_NEIGHBORHOOD_SQL = `
WITH seed_entities AS (
    SELECT entity_id
    FROM entities
    WHERE (?3 = 'global' OR namespace = ?3 OR namespace = 'global')
      AND EXISTS (
          SELECT 1 FROM json_each(?1) j
          WHERE LENGTH(TRIM(j.value)) > 0
            AND (
                LOWER(entities.entity_id) = LOWER(TRIM(j.value))
                OR LOWER(entities.canonical_name) = LOWER(TRIM(j.value))
                OR LOWER(entities.entity_id) LIKE '%' || LOWER(TRIM(j.value)) || '%'
                OR LOWER(entities.canonical_name) LIKE '%' || LOWER(TRIM(j.value)) || '%'
            )
      )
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
          json_array_length(?1) = 0
          OR e.source_entity IN (SELECT entity_id FROM seed_entities)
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
      AND json_array_length(?1) > 0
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
LIMIT COALESCE(?4, 30);
`;
