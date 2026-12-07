/**
 * Shared TypeScript contracts for Lemon Ledger v0.4.
 * Covers core cognitive engine (src/core/*, src/mcp/*, src/ledger-do.ts),
 * the modular 4-tab Cognitive Dashboard (src/modules/dashboard/*),
 * the opt-in OAuth 2.1 / OIDC connector module (src/modules/oauth/*),
 * and the opt-in Hybrid Cloud-to-LAN Federation module (src/modules/federation/*).
 */

export type LlmProviderName = "workers_ai" | "openai_compatible" | "anthropic";

export interface Env {
  LEDGER_DO: DurableObjectNamespace;
  VECTOR_INDEX: VectorizeIndex;
  AI: Ai;

  // Optional Cloudflare Queues binding for async batch jobs (auto-falls back to sync when unset)
  LEDGER_QUEUE?: Queue<AsyncJobQueueMessage>;

  // Optional Cloudflare KV binding for OAuth jti revocation, JWKS caching & auth rate limiting
  LEDGER_CACHE?: KVNamespace;

  // Optional Tier-2 Archive Federation bindings (src/modules/federation/)
  ARCHIVE_DB?: D1Database;
  ARCHIVE_VECTOR_INDEX?: VectorizeIndex;

  // Declarative tenant & behavior vars
  LEDGER_NAME?: string;
  LEDGER_INSTANCE_ID?: string;
  DEFAULT_NAMESPACE?: string;
  ALLOWED_NAMESPACES?: string;
  NAMESPACE_ROUTING_JSON?: string;
  PROTECTED_ENTITY_PATTERNS?: string;
  LEDGER_CONFIG_JSON?: string;

  // Embedding, reranking & pluggable LLM vars
  EMBEDDING_MODEL?: string;
  RERANKER_MODEL?: string;
  LLM_PROVIDER?: LlmProviderName;
  LLM_MODEL?: string;
  LLM_FALLBACK_MODEL?: string;
  LLM_API_BASE?: string;
  LLM_API_KEY?: string;
  ALLOW_INSECURE_LLM_BASE?: string;

  // Authentication & optional content guard
  MCP_BEARER_TOKEN?: string;
  CONTENT_DENYLIST_B64?: string;

  // Opt-in OAuth 2.1 / OIDC connector (src/modules/oauth/)
  OAUTH_ENABLED?: string;
  OAUTH_HMAC_SECRET?: string;
  OAUTH_SERVER_ORIGIN?: string;
  OAUTH_CLIENT_ID?: string;
  OAUTH_CLIENT_SECRET?: string;
  OAUTH_OIDC_ISSUER?: string;
  OAUTH_TEAM_DOMAIN?: string;
  OAUTH_AUTHORIZATION_ENDPOINT?: string;
  OAUTH_TOKEN_ENDPOINT?: string;
  OAUTH_JWKS_URI?: string;
  OAUTH_USERINFO_ENDPOINT?: string;
  OAUTH_SCOPES?: string;
  OAUTH_REQUIRE_PKCE?: string;
  OAUTH_REDIRECT_PRESETS?: string;
  OAUTH_ALLOWED_REDIRECT_ORIGINS?: string;
  OAUTH_ALLOWED_ORIGINS?: string;
  OAUTH_ACCESS_TOKEN_TTL_SECONDS?: string;
  OAUTH_REFRESH_TOKEN_TTL_SECONDS?: string;
  OAUTH_RATE_LIMIT_MAX_FAILURES?: string;
  OAUTH_RATE_LIMIT_WINDOW_SECONDS?: string;
  ALLOW_INSECURE_OIDC_ISSUER?: string;

  // Opt-in Hybrid Cloud-to-LAN Federation (src/modules/federation/)
  FEDERATION_ENABLED?: string;
  ARCHIVE_EMBEDDING_MODEL?: string;
  ARCHIVE_FTS_TABLE?: string;
  ARCHIVE_DOCS_TABLE?: string;
  FEDERATION_ARCHIVE_FTS_WEIGHT?: string;
  FEDERATION_ARCHIVE_VEC_WEIGHT?: string;
  FEDERATION_ARCHIVE_MAX_CANDIDATES?: string;
  FEDERATION_ARCHIVE_SNIPPET_CHARS?: string;
  FEDERATION_SYNC_MAX_BATCH?: string;
  FEDERATION_SYNC_NAMESPACE?: string;

  // Nocturnal consolidation tuning
  CONSOLIDATION_HOUR_UTC?: string;
  DECAY_HALF_LIFE_DAYS?: string;
}

export type MemoryType = "semantic" | "procedural" | "episodic_summary";

export interface MemoryRecord {
  id: string;
  namespace: string;
  memory_type: MemoryType;
  title: string;
  content: string;
  summary: string | null;
  source_uri: string | null;
  token_count: number;
  importance: number;
  confidence: number;
  access_count: number;
  validated_count: number;
  invalidated_count: number;
  last_validated_at: number | null;
  superseded_by: string | null;
  metadata_json: string;
  source_event_ids_json?: string;
  created_at: number;
  updated_at: number;
  last_accessed_at: number;
}

export type EntityType = "device" | "service" | "domain" | "project" | "concept" | "person";

export interface EntityRecord {
  entity_id: string;
  namespace: string;
  entity_type: EntityType;
  canonical_name: string;
  description: string | null;
  pagerank_score: number;
  attributes_json: string;
  updated_at: number;
}

export interface GraphTripleInput {
  subjectId: string;
  subjectName?: string;
  subjectType?: EntityType;
  relation: string;
  objectId: string;
  objectName?: string;
  objectType?: EntityType;
  weight?: number;
}

export interface GraphTriple {
  edge_id?: string;
  subject_id?: string;
  subject_name: string;
  relation: string;
  object_id?: string;
  object_name: string;
  graph_salience: number;
  hop_depth?: number;
  evidence_memory_id?: string | null;
}

export interface GraphNeighborhoodRow {
  edge_id: string;
  source_entity: string;
  subject_name: string;
  subject_type: string;
  subject_pagerank: number;
  relation: string;
  target_entity: string;
  object_name: string;
  object_type: string;
  object_pagerank: number;
  weight: number;
  hop_depth: number;
  graph_salience: number;
  evidence_memory_id: string | null;
  namespace: string;
}

export interface RememberFactParams {
  id?: string;
  namespace?: string;
  memoryType?: MemoryType;
  title: string;
  content: string;
  summary?: string;
  sourceUri?: string;
  importance?: number;
  confidence?: number;
  metadata?: Record<string, unknown>;
  sourceEventIds?: number[];
  triples?: GraphTripleInput[];
  clientId?: string;
}

export interface RememberFactResult {
  id: string;
  namespace: string;
  operation: "INSERT" | "UPDATE";
  tokenCount: number;
  vectorIndexed: boolean;
  triplesStored: number;
  mutationId: number | null;
}

export interface BulkRememberParams {
  items: RememberFactParams[];
  clientId?: string;
}

export interface BulkRememberResult {
  total: number;
  succeeded: number;
  failed: number;
  results: Array<
    | { index: number; ok: true; result: RememberFactResult }
    | { index: number; ok: false; error: string }
  >;
}

export interface ForgetMemoryParams {
  memoryId: string;
  mode?: "soft_retire" | "hard_delete";
  reason?: string;
  retireLinkedEdges?: boolean;
  clientId?: string;
}

export interface ForgetMemoryResult {
  memoryId: string;
  mode: "soft_retire" | "hard_delete";
  deleted: boolean;
  retiredEdges: number;
  protectedEdgesSkipped: number;
  vectorDeleted: boolean;
  mutationId: number | null;
}

export interface HybridRecallParams {
  query: string;
  namespace?: string;
  tokenBudget?: number;
  halfLifeDays?: number;
  topK?: number;
  explain?: boolean;
  maxHops?: number;
  packingOrder?: "u_shaped" | "descending";
  minConfidence?: number;
  readOnly?: boolean;
}

export interface ScoreExplanation {
  lexicalRank: number | null;
  vectorRank: number | null;
  vectorScore: number | null;
  archiveFtsRank?: number | null;
  archiveVecRank?: number | null;
  rrfScore: number;
  rerankScore: number | null;
  recencyDecay: number;
  effectiveHalfLifeDays?: number;
  accessCount?: number;
  accessBoost?: number;
  importanceBoost: number;
  confidenceMultiplier: number;
  finalScore: number;
}

export interface RankedCandidate {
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
  accessCount?: number;
  sourceEventIds?: number[];
  sourceTier?: "ledger" | "archive";
  updatedAt: number;
  score: number;
  explanation?: ScoreExplanation;
}

export interface HybridRecallResult {
  query: string;
  namespace: string;
  contextXml: string;
  tokenBudget: number;
  estimatedTokens: number;
  memories: RankedCandidate[];
  graphTriples: GraphTriple[];
  activeDecisions: ActiveDecisionRow[];
  telemetry: {
    lexicalCount: number;
    vectorCount: number;
    reranked: boolean;
    packingOrder: "u_shaped" | "descending";
    latencyMs: number;
    federated?: boolean;
    archiveFtsCount?: number;
    archiveVecCount?: number;
  };
}

export interface LogDecisionParams {
  decisionId?: string;
  namespace?: string;
  title: string;
  decision: string;
  rationale: string;
  supersedes?: string;
  sourceEventIds?: number[];
  clientId?: string;
}

export interface ActiveDecisionRow {
  decision_id: string;
  namespace: string;
  title: string;
  decision: string;
  rationale: string;
  status: "active" | "superseded" | "deprecated";
  superseded_by: string | null;
  source_event_ids_json?: string;
  created_at: number;
}

export interface LogDecisionResult {
  decisionId: string;
  namespace: string;
  status: "active";
  supersededDecisionId: string | null;
}

export type EpisodicEventType =
  | "tool_call"
  | "observation"
  | "checkpoint"
  | "architecture_review"
  | "bug_resolution"
  | "error_resolution";

export interface LogEpisodicEventParams {
  sessionId: string;
  clientId?: string;
  eventType: EpisodicEventType;
  payload: string;
}

export interface EpisodicLogRow {
  log_id: number;
  session_id: string;
  client_id: string;
  event_type: EpisodicEventType;
  payload: string;
  consolidated: number;
  created_at: number;
}

export interface LogEpisodicEventResult {
  logId: number;
  sessionId: string;
  clientId: string;
  eventType: EpisodicEventType;
  nextConsolidationAlarmMs: number | null;
}

export type EventLogQueryMode = "describe" | "search" | "window" | "sql";

export interface QueryEventLogParams {
  mode: EventLogQueryMode;
  query?: string;
  logId?: number;
  windowRadius?: number;
  sessionId?: string;
  clientId?: string;
  eventType?: EpisodicEventType;
  sql?: string;
  limit?: number;
}

export interface QueryEventLogResult {
  mode: EventLogQueryMode;
  totalEvents?: number;
  pendingEvents?: number;
  consolidatedEvents?: number;
  quarantinedEvents?: number;
  ftsSyncedEvents?: number;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  events?: EpisodicLogRow[];
  rowCount: number;
  truncated?: boolean;
}

export type OutcomeStatus = "success" | "partial" | "failure" | "abandoned";

export interface OutcomeRow {
  outcome_id: string;
  session_id: string;
  namespace: string;
  task_type: string;
  query: string;
  status: OutcomeStatus;
  result_summary: string;
  failed_attempts: string | null;
  cited_memory_ids_json: string;
  verifier: string | null;
  evidence_uri: string | null;
  operator_feedback: number | null;
  client_id: string;
  created_at: number;
}

export interface RecordOutcomeParams {
  outcomeId?: string;
  sessionId: string;
  namespace?: string;
  taskType: string;
  query: string;
  status: OutcomeStatus;
  resultSummary: string;
  failedAttempts?: string;
  citedMemoryIds?: string[];
  verifier?: string;
  evidenceUri?: string;
  operatorFeedback?: -1 | 0 | 1;
  clientId?: string;
  logEpisodic?: boolean;
}

export interface GetOutcomesParams {
  namespace?: string;
  status?: OutcomeStatus | "all";
  hours?: number;
  limit?: number;
}

export type ValidationVerdict = "confirmed" | "weakened" | "invalid";

export interface MemoryValidationRow {
  validation_id: number;
  memory_id: string;
  verdict: ValidationVerdict;
  previous_confidence: number | null;
  new_confidence: number | null;
  evidence_uri: string | null;
  notes: string | null;
  client_id: string;
  observed_at: number;
  created_at: number;
}

export interface ValidateMemoryParams {
  memoryId: string;
  verdict: ValidationVerdict;
  evidenceUri?: string;
  notes?: string;
  observedAt?: number;
  autoRetireOnInvalid?: boolean;
  clientId?: string;
}

export interface ValidateMemoryResult {
  validationId: number;
  memoryId: string;
  verdict: ValidationVerdict;
  previousConfidence: number;
  newConfidence: number;
  autoRetired: boolean;
}

export type ConflictType =
  | "semantic_contradiction"
  | "triple_conflict"
  | "adr_drift"
  | "outcome_failure_audit";
export type ConflictSeverity = "low" | "medium" | "high";
export type ConflictAction = "keep" | "supersede" | "merge" | "dismiss";

export interface MemoryConflictRow {
  conflict_id: number;
  run_id: number | null;
  namespace: string;
  conflict_type: ConflictType;
  severity: ConflictSeverity;
  existing_memory_id: string | null;
  existing_title: string | null;
  existing_snippet: string | null;
  existing_edge_id: string | null;
  existing_decision_id: string | null;
  new_memory_id: string | null;
  new_title: string | null;
  new_snippet: string | null;
  new_edge_id: string | null;
  reason: string;
  suggested_action: ConflictAction;
  merged_content_proposal: string | null;
  status: "pending" | "resolved";
  resolution_action: ConflictAction | null;
  resolved_by: string | null;
  created_at: number;
  resolved_at: number | null;
}

export interface GetConflictsParams {
  status?: "pending" | "resolved" | "all";
  namespace?: string;
  limit?: number;
}

export interface ResolveConflictParams {
  conflictId: number;
  action: ConflictAction;
  mergedContent?: string;
  clientId?: string;
}

export interface ResolveConflictResult {
  conflictId: number;
  action: ConflictAction;
  status: "resolved";
  affectedMemoryIds: string[];
  mutationIds: number[];
}

export interface AuditContradictionsParams {
  memoryId?: string;
  runId?: number | null;
  hours?: number;
  namespace?: string;
  limit?: number;
}

export type MutationOperation = "INSERT" | "UPDATE" | "DELETE" | "CONSOLIDATE" | "ROLLBACK";

export interface MutationAuditRow {
  mutation_id: number;
  memory_id: string;
  namespace: string;
  memory_type: string;
  operation: MutationOperation;
  client_id: string;
  old_title: string | null;
  old_content: string | null;
  old_summary: string | null;
  old_importance: number | null;
  old_source_event_ids_json?: string | null;
  old_namespace?: string | null;
  old_memory_type?: string | null;
  old_metadata_json?: string | null;
  old_source_uri?: string | null;
  new_title: string | null;
  new_content: string | null;
  new_summary: string | null;
  new_importance: number | null;
  new_source_event_ids_json?: string | null;
  source_uri: string | null;
  rolled_back: number;
  created_at: number;
}

export interface OvernightDiffParams {
  hours?: number;
  clientId?: string;
  namespace?: string;
  memoryId?: string;
  operation?: "ALL" | MutationOperation;
  excludeDaemons?: boolean;
  limit?: number;
}

export interface OvernightDiffResult {
  lookbackHours: number;
  sinceEpoch: number;
  mutations: MutationAuditRow[];
  consolidationRuns: ConsolidationRunRow[];
  recentDecisions: ActiveDecisionRow[];
  pendingConflictsCount: number;
}

export interface RollbackMutationParams {
  mutationId?: number;
  memoryId?: string;
  clientId?: string;
}

export interface RollbackMutationResult {
  rolledBackMutationId: number;
  rollbackAuditId: number;
  memoryId: string;
  restoredOperation: MutationOperation;
  vectorSynced: boolean;
}

export interface ConsolidationRunRow {
  run_id: number;
  digest_memory_id: string | null;
  events_count: number;
  clients_json: string;
  log_ids_json: string;
  digest_title: string | null;
  digest_content: string | null;
  trigger_source: string;
  created_at: number;
}

export interface ConsolidationResult {
  runId: number | null;
  eventsProcessed: number;
  digestMemoryId: string | null;
  conflictsDetected: number;
  failureOutcomeAuditsCount: number;
  decayedMemories: number;
  nextAlarmMs: number | null;
}

export interface SearchGraphParams {
  entities?: string[];
  relation?: string;
  namespace?: string;
  maxHops?: number;
  limit?: number;
}

export interface SearchGraphResult {
  namespace: string;
  maxHops: number;
  edgeCount: number;
  edges: GraphNeighborhoodRow[];
}

export interface LedgerHealthResult {
  version: string;
  instanceId: string;
  ledgerName: string;
  llmProvider: LlmProviderName;
  queueEnabled: boolean;
  oauthEnabled: boolean;
  kvCacheEnabled: boolean;
  federationEnabled: boolean;
  counts: {
    activeMemories: number;
    supersededMemories: number;
    entities: number;
    activeEdges: number;
    activeDecisions: number;
    pendingEpisodicLogs: number;
    pendingConflicts: number;
    outcomes: number;
    validations: number;
    mutations: number;
    asyncJobs: number;
  };
  namespaces: Array<{ namespace: string; count: number }>;
  observedClients: string[];
  lastConsolidation: ConsolidationRunRow | null;
  nextAlarmMs: number | null;
}

export type AsyncJobType = "reindex_memories" | "text_replace_cross_layer";
export type AsyncJobStatus = "queued" | "running" | "completed" | "failed";

export interface AsyncJobRow {
  job_id: string;
  job_type: AsyncJobType;
  status: AsyncJobStatus;
  payload_json: string | null;
  result_json: string | null;
  error: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
}

export interface AsyncJobQueueMessage {
  jobId: string;
  jobType: AsyncJobType;
  payload: ReindexMemoriesParams | ReplaceTextAcrossLayersParams;
}

export interface ReindexMemoriesParams {
  memoryIds?: string[];
  namespace?: string;
  hours?: number;
  rebuildFts?: boolean;
  limit?: number;
}

export interface TextReplacementRule {
  pattern: string;
  flags?: string;
  replacement: string;
}

export interface ReplaceTextAcrossLayersParams {
  rules: TextReplacementRule[];
  dryRun?: boolean;
  reindexVectors?: boolean;
  includeSourceUri?: boolean;
  maxSamplesPerTable?: number;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LlmChatOptions {
  messages: LlmMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  modelOverride?: string;
}

export interface LlmChatResult {
  text: string;
  provider: LlmProviderName;
  model: string;
  usedFallback: boolean;
}

export interface LlmProvider {
  readonly name: LlmProviderName;
  chat(options: LlmChatOptions): Promise<LlmChatResult>;
}

export interface DashboardClientSurface {
  clientId: string;
  totalEvents: number;
  mutationsCount: number;
  episodicCount: number;
  outcomesCount: number;
  validationsCount: number;
  lastSeenAt: number;
}

export interface DashboardStorageEngine {
  id: string;
  name: string;
  engine: string;
  status: "active" | "optional_unbound" | "idle";
  count: number;
  detail: string;
  lastActivityAt: number;
}

export interface NamespaceTypeMatrixRow {
  namespace: string;
  semantic: number;
  procedural: number;
  episodic_summary: number;
  total: number;
}

export interface DashboardGraphNode {
  entity_id: string;
  canonical_name: string;
  entity_type: string;
  namespace: string;
  pagerank_score: number;
}

export interface DashboardSnapshotResult {
  health: LedgerHealthResult;
  configuredNamespaces: string[];
  defaultNamespace: string;
  clientSurfaces: DashboardClientSurface[];
  storageEngines: DashboardStorageEngine[];
  namespaceTypeMatrix: NamespaceTypeMatrixRow[];
  typeCounts: {
    semantic: number;
    procedural: number;
    episodic_summary: number;
    retired: number;
  };
  recentDecisions: ActiveDecisionRow[];
  recentEpisodicLogs: EpisodicLogRow[];
  recentConsolidationRuns: ConsolidationRunRow[];
  recentMutations: MutationAuditRow[];
  recentOutcomes: OutcomeRow[];
  conflicts: MemoryConflictRow[];
  conflictCounts: {
    pending: number;
    resolved: number;
    total: number;
  };
  graph: {
    nodes: DashboardGraphNode[];
    edges: GraphNeighborhoodRow[];
  };
  asyncJobs: AsyncJobRow[];
  l2Stats: {
    totalEvents: number;
    pendingEvents: number;
    consolidatedEvents: number;
    quarantinedEvents: number;
    ftsSyncedEvents: number;
  };
}

export type MemoryExplorerSortBy =
  | "updated_desc"
  | "importance_desc"
  | "confidence_desc"
  | "confidence_asc"
  | "validated_desc"
  | "invalidated_desc"
  | "access_desc";

export interface SearchMemoriesPaginatedParams {
  query?: string;
  namespace?: string;
  memoryType?: string;
  idPrefix?: string;
  sourceUriContains?: string;
  sourceEventId?: number;
  hasSourceEvents?: "all" | "with_l2" | "without_l2";
  validationState?: "all" | "validated" | "invalidated" | "unvalidated" | "failure_flagged";
  includeRetired?: boolean;
  sortBy?: MemoryExplorerSortBy | string;
  offset?: number;
  limit?: number;
}

export interface DashboardMemoryListItem extends MemoryRecord {
  sourceEventIds: number[];
  pendingConflictsCount: number;
  failureAuditCount: number;
}

export interface SearchMemoriesPaginatedResult {
  items: DashboardMemoryListItem[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface GetMemoryDetailResult {
  memory: MemoryRecord;
  sourceEventIds: number[];
  linkedEvents: EpisodicLogRow[];
  linkedConflicts: MemoryConflictRow[];
  validations: MemoryValidationRow[];
  linkedEdges: GraphNeighborhoodRow[];
}

export interface ReassignNamespaceParams {
  memoryIds?: string[];
  sourceEventIds?: number[];
  decisionIds?: string[];
  targetNamespace: string;
  dryRun?: boolean;
  reindexVectors?: boolean;
  updateEdges?: boolean;
  allowProtected?: boolean;
  clientId?: string;
}

export interface ReassignNamespaceSample {
  kind: "memory" | "decision";
  id: string;
  from: string;
  to: string;
  memoryType?: string;
  title: string;
  sourceEventIds: number[];
}

export interface ReassignNamespaceResult {
  ok: boolean;
  dryRun: boolean;
  targetNamespace: string;
  error?: string;
  matchedMemories: number;
  matchedDecisions: number;
  alreadyInTargetCount: number;
  skippedProtected: string[];
  updatedMemories: number;
  updatedDecisions: number;
  updatedEdges: number;
  updatedConflicts: number;
  ftsRebuilt: boolean;
  vectorsUpdated: number;
  vectorSyncFailed: number;
  warnings: string[];
  mutationIds: number[];
  movedMemoryIds: string[];
  movedDecisionIds: string[];
  samples: ReassignNamespaceSample[];
}

export interface PurgeEpisodicLogsParams {
  olderThanHours?: number;
  onlyConsolidated?: boolean;
  limit?: number;
}

export interface PurgeEpisodicLogsResult {
  deletedCount: number;
  remainingPending: number;
  remainingTotal: number;
}

/**
 * Core Durable Object RPC contract matching all 13 MCP tools plus dashboard & maintenance ops.
 */
export interface LedgerServiceContract {
  bulkRemember(params: BulkRememberParams): Promise<BulkRememberResult>;
  forgetMemory(params: ForgetMemoryParams): Promise<ForgetMemoryResult>;
  getLedgerHealth(): Promise<LedgerHealthResult>;
  getOvernightDiff(params?: OvernightDiffParams): Promise<OvernightDiffResult>;
  hybridRecall(params: HybridRecallParams): Promise<HybridRecallResult>;
  logDecision(params: LogDecisionParams): Promise<LogDecisionResult>;
  logEpisodicEvent(params: LogEpisodicEventParams): Promise<LogEpisodicEventResult>;
  queryEventLog(params: QueryEventLogParams): Promise<QueryEventLogResult>;
  recordOutcome(params: RecordOutcomeParams): Promise<OutcomeRow>;
  getOutcomes(params?: GetOutcomesParams): Promise<OutcomeRow[]>;
  rememberFact(params: RememberFactParams): Promise<RememberFactResult>;
  resolveConflict(params: ResolveConflictParams): Promise<ResolveConflictResult>;
  getConflicts(params?: GetConflictsParams): Promise<MemoryConflictRow[]>;
  auditContradictions(
    params?: AuditContradictionsParams
  ): Promise<{ conflictsDetected: number; conflicts: MemoryConflictRow[] }>;
  searchGraph(params?: SearchGraphParams): Promise<SearchGraphResult>;
  validateMemory(params: ValidateMemoryParams): Promise<ValidateMemoryResult>;
  rollbackMutation(params: RollbackMutationParams): Promise<RollbackMutationResult>;
  runConsolidation(triggerSource?: string): Promise<ConsolidationResult>;
  enqueueOrRunJob(
    jobType: AsyncJobType,
    payload: ReindexMemoriesParams | ReplaceTextAcrossLayersParams
  ): Promise<{ jobId: string; mode: "queued" | "sync"; status: AsyncJobStatus }>;
  processQueuedJob(message: AsyncJobQueueMessage): Promise<AsyncJobRow>;
  getDashboardSnapshot(): Promise<DashboardSnapshotResult>;
  getMemoryDetail(memoryId: string): Promise<GetMemoryDetailResult | null>;
  searchMemoriesPaginated(
    params?: SearchMemoriesPaginatedParams
  ): Promise<SearchMemoriesPaginatedResult>;
  reassignNamespace(params: ReassignNamespaceParams): Promise<ReassignNamespaceResult>;
  purgeEpisodicLogs(params?: PurgeEpisodicLogsParams): Promise<PurgeEpisodicLogsResult>;
}
