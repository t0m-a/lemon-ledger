/**
 * LemonLedgerDO — SQLite-backed Durable Object facade implementing LedgerServiceContract.
 * Initializes schema, enforces opt-in content policy across all ingestion paths,
 * schedules nocturnal consolidation alarms, and delegates domain logic to src/core/*.
 */

import { DurableObject } from "cloudflare:workers";
import { loadLedgerConfig, type CompiledLedgerConfig } from "./config";
import { isFederationEnabled } from "./modules/federation";
import { isOAuthEnabled } from "./modules/oauth/config";
import { logEpisodicEvent, runConsolidation } from "./core/consolidation";
import {
  getDashboardSnapshot,
  getMemoryDetail,
  purgeEpisodicLogs,
  reassignNamespace,
  searchMemoriesPaginated
} from "./core/dashboard-ops";
import { queryEventLog } from "./core/event-log";
import {
  auditContradictions,
  getConflicts,
  getOutcomes,
  getOvernightDiff,
  logDecision,
  recordOutcome,
  resolveConflict,
  rollbackMutation,
  validateMemory
} from "./core/governance";
import { searchGraph } from "./core/graph";
import { enqueueOrRunJob, processQueuedJob } from "./core/jobs";
import { hybridRecall } from "./core/retrieval";
import {
  bulkRemember,
  forgetMemory,
  initLedgerSchema,
  rememberFact,
  type CoreContext
} from "./core/storage";
import { assertContentAllowed } from "./denylist";
import { createLlmProvider } from "./llm-provider";
import type {
  AsyncJobQueueMessage,
  AsyncJobRow,
  AsyncJobStatus,
  AsyncJobType,
  AuditContradictionsParams,
  BulkRememberParams,
  BulkRememberResult,
  ConsolidationResult,
  ConsolidationRunRow,
  DashboardSnapshotResult,
  Env,
  ForgetMemoryParams,
  ForgetMemoryResult,
  GetConflictsParams,
  GetMemoryDetailResult,
  GetOutcomesParams,
  HybridRecallParams,
  HybridRecallResult,
  LedgerHealthResult,
  LedgerServiceContract,
  LlmProvider,
  LogDecisionParams,
  LogDecisionResult,
  LogEpisodicEventParams,
  LogEpisodicEventResult,
  MemoryConflictRow,
  OutcomeRow,
  OvernightDiffParams,
  OvernightDiffResult,
  PurgeEpisodicLogsParams,
  PurgeEpisodicLogsResult,
  QueryEventLogParams,
  QueryEventLogResult,
  ReassignNamespaceParams,
  ReassignNamespaceResult,
  RecordOutcomeParams,
  ReindexMemoriesParams,
  RememberFactParams,
  RememberFactResult,
  ReplaceTextAcrossLayersParams,
  ResolveConflictParams,
  ResolveConflictResult,
  RollbackMutationParams,
  RollbackMutationResult,
  SearchGraphParams,
  SearchGraphResult,
  SearchMemoriesPaginatedParams,
  SearchMemoriesPaginatedResult,
  ValidateMemoryParams,
  ValidateMemoryResult
} from "./types";
import { LEDGER_VERSION } from "./version";

function queryScalarCount(sql: SqlStorage, query: string): number {
  const row = sql.exec<Record<string, SqlStorageValue>>(query).one();
  return Number(row.c ?? 0);
}

export class LemonLedgerDO extends DurableObject<Env> implements LedgerServiceContract {
  private readonly config: CompiledLedgerConfig;
  private readonly llm: LlmProvider;
  private schemaReady = false;
  private consolidationInFlight: Promise<ConsolidationResult> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.config = loadLedgerConfig(env);
    try {
      this.llm = createLlmProvider(env, this.config);
    } catch {
      this.llm = createLlmProvider({ ...env, LLM_PROVIDER: "workers_ai" }, this.config);
    }

    this.ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    initLedgerSchema(this.ctx.storage.sql);
    this.schemaReady = true;
  }

  private getCoreContext(): CoreContext {
    this.ensureSchema();
    return {
      sql: this.ctx.storage.sql,
      storage: this.ctx.storage,
      env: this.env,
      config: this.config,
      llm: this.llm,
      beforePersist: (texts) => assertContentAllowed(texts, this.env.CONTENT_DENYLIST_B64)
    };
  }

  async bulkRemember(params: BulkRememberParams): Promise<BulkRememberResult> {
    return bulkRemember(this.getCoreContext(), params);
  }

  async forgetMemory(params: ForgetMemoryParams): Promise<ForgetMemoryResult> {
    return forgetMemory(this.getCoreContext(), params);
  }

  async getLedgerHealth(): Promise<LedgerHealthResult> {
    this.ensureSchema();
    const sql = this.ctx.storage.sql;

    const counts = {
      activeMemories: queryScalarCount(
        sql,
        "SELECT COUNT(*) AS c FROM memories WHERE superseded_by IS NULL"
      ),
      supersededMemories: queryScalarCount(
        sql,
        "SELECT COUNT(*) AS c FROM memories WHERE superseded_by IS NOT NULL"
      ),
      entities: queryScalarCount(sql, "SELECT COUNT(*) AS c FROM entities"),
      activeEdges: queryScalarCount(
        sql,
        "SELECT COUNT(*) AS c FROM edges WHERE valid_until IS NULL"
      ),
      activeDecisions: queryScalarCount(
        sql,
        "SELECT COUNT(*) AS c FROM decisions WHERE status = 'active'"
      ),
      pendingEpisodicLogs: queryScalarCount(
        sql,
        "SELECT COUNT(*) AS c FROM episodic_logs WHERE consolidated = 0"
      ),
      pendingConflicts: queryScalarCount(
        sql,
        "SELECT COUNT(*) AS c FROM memory_conflicts WHERE status = 'pending'"
      ),
      outcomes: queryScalarCount(sql, "SELECT COUNT(*) AS c FROM outcomes"),
      validations: queryScalarCount(sql, "SELECT COUNT(*) AS c FROM memory_validations"),
      mutations: queryScalarCount(sql, "SELECT COUNT(*) AS c FROM memory_mutations"),
      asyncJobs: queryScalarCount(sql, "SELECT COUNT(*) AS c FROM async_jobs")
    };

    const namespaceRows = sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT namespace, COUNT(*) AS count
         FROM memories
         WHERE superseded_by IS NULL
         GROUP BY namespace
         ORDER BY count DESC, namespace ASC`
      )
      .toArray();
    const namespaces = namespaceRows.map((row) => ({
      namespace: String(row.namespace),
      count: Number(row.count ?? 0)
    }));

    const clientRows = sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT DISTINCT client_id
         FROM (
           SELECT client_id FROM memory_mutations
           UNION
           SELECT client_id FROM episodic_logs
           UNION
           SELECT client_id FROM outcomes
           UNION
           SELECT client_id FROM memory_validations
         )
         WHERE client_id IS NOT NULL AND TRIM(client_id) != ''
         ORDER BY client_id ASC`
      )
      .toArray();
    const observedClients = clientRows.map((row) => String(row.client_id));

    const consolidationRows = sql
      .exec<Record<string, SqlStorageValue>>(
        `SELECT run_id, digest_memory_id, events_count, clients_json, log_ids_json,
                digest_title, digest_content, trigger_source, created_at
         FROM consolidation_runs
         ORDER BY created_at DESC, run_id DESC
         LIMIT 1`
      )
      .toArray();

    let lastConsolidation: ConsolidationRunRow | null = null;
    if (consolidationRows.length > 0) {
      const row = consolidationRows[0];
      lastConsolidation = {
        run_id: Number(row.run_id),
        digest_memory_id:
          row.digest_memory_id !== null && row.digest_memory_id !== undefined
            ? String(row.digest_memory_id)
            : null,
        events_count: Number(row.events_count ?? 0),
        clients_json: String(row.clients_json ?? "[]"),
        log_ids_json: String(row.log_ids_json ?? "[]"),
        digest_title:
          row.digest_title !== null && row.digest_title !== undefined
            ? String(row.digest_title)
            : null,
        digest_content:
          row.digest_content !== null && row.digest_content !== undefined
            ? String(row.digest_content)
            : null,
        trigger_source: String(row.trigger_source ?? "alarm"),
        created_at: Number(row.created_at ?? 0)
      };
    }

    const alarmValue = await this.ctx.storage.getAlarm();
    const nextAlarmMs = alarmValue ?? null;

    return {
      version: LEDGER_VERSION,
      instanceId: this.config.instanceId,
      ledgerName: this.config.ledgerName,
      llmProvider: this.llm.name,
      queueEnabled: Boolean(
        this.env.LEDGER_QUEUE && typeof this.env.LEDGER_QUEUE.send === "function"
      ),
      oauthEnabled: isOAuthEnabled(this.env),
      kvCacheEnabled: Boolean(
        this.env.LEDGER_CACHE && typeof this.env.LEDGER_CACHE.get === "function"
      ),
      federationEnabled: isFederationEnabled(this.env),
      counts,
      namespaces,
      observedClients,
      lastConsolidation,
      nextAlarmMs
    };
  }

  async getOvernightDiff(params?: OvernightDiffParams): Promise<OvernightDiffResult> {
    return getOvernightDiff(this.getCoreContext(), params);
  }

  async hybridRecall(params: HybridRecallParams): Promise<HybridRecallResult> {
    return hybridRecall(this.getCoreContext(), params);
  }

  async logDecision(params: LogDecisionParams): Promise<LogDecisionResult> {
    return logDecision(this.getCoreContext(), params);
  }

  async logEpisodicEvent(params: LogEpisodicEventParams): Promise<LogEpisodicEventResult> {
    return logEpisodicEvent(this.getCoreContext(), params);
  }

  async queryEventLog(params: QueryEventLogParams): Promise<QueryEventLogResult> {
    return queryEventLog(this.getCoreContext(), params);
  }

  async recordOutcome(params: RecordOutcomeParams): Promise<OutcomeRow> {
    return recordOutcome(this.getCoreContext(), params);
  }

  async getOutcomes(params?: GetOutcomesParams): Promise<OutcomeRow[]> {
    return getOutcomes(this.getCoreContext(), params);
  }

  async rememberFact(params: RememberFactParams): Promise<RememberFactResult> {
    return rememberFact(this.getCoreContext(), params);
  }

  async resolveConflict(params: ResolveConflictParams): Promise<ResolveConflictResult> {
    return resolveConflict(this.getCoreContext(), params);
  }

  async getConflicts(params?: GetConflictsParams): Promise<MemoryConflictRow[]> {
    this.ensureSchema();
    return getConflicts(this.ctx.storage.sql, params);
  }

  async auditContradictions(
    params?: AuditContradictionsParams
  ): Promise<{ conflictsDetected: number; conflicts: MemoryConflictRow[] }> {
    return auditContradictions(this.getCoreContext(), params);
  }

  async searchGraph(params?: SearchGraphParams): Promise<SearchGraphResult> {
    return searchGraph(this.getCoreContext(), params);
  }

  async validateMemory(params: ValidateMemoryParams): Promise<ValidateMemoryResult> {
    return validateMemory(this.getCoreContext(), params);
  }

  async rollbackMutation(params: RollbackMutationParams): Promise<RollbackMutationResult> {
    return rollbackMutation(this.getCoreContext(), params);
  }

  async runConsolidation(triggerSource = "alarm"): Promise<ConsolidationResult> {
    if (this.consolidationInFlight) {
      return this.consolidationInFlight;
    }
    this.consolidationInFlight = runConsolidation(this.getCoreContext(), triggerSource).finally(
      () => {
        this.consolidationInFlight = null;
      }
    );
    return this.consolidationInFlight;
  }

  async enqueueOrRunJob(
    jobType: AsyncJobType,
    payload: ReindexMemoriesParams | ReplaceTextAcrossLayersParams
  ): Promise<{ jobId: string; mode: "queued" | "sync"; status: AsyncJobStatus }> {
    return enqueueOrRunJob(this.getCoreContext(), jobType, payload);
  }

  async processQueuedJob(message: AsyncJobQueueMessage): Promise<AsyncJobRow> {
    return processQueuedJob(this.getCoreContext(), message);
  }

  async getDashboardSnapshot(): Promise<DashboardSnapshotResult> {
    const health = await this.getLedgerHealth();
    return getDashboardSnapshot(this.getCoreContext(), health);
  }

  async getMemoryDetail(memoryId: string): Promise<GetMemoryDetailResult | null> {
    return getMemoryDetail(this.getCoreContext(), memoryId);
  }

  async searchMemoriesPaginated(
    params?: SearchMemoriesPaginatedParams
  ): Promise<SearchMemoriesPaginatedResult> {
    return searchMemoriesPaginated(this.getCoreContext(), params);
  }

  async reassignNamespace(params: ReassignNamespaceParams): Promise<ReassignNamespaceResult> {
    return reassignNamespace(this.getCoreContext(), params);
  }

  async purgeEpisodicLogs(params?: PurgeEpisodicLogsParams): Promise<PurgeEpisodicLogsResult> {
    return purgeEpisodicLogs(this.getCoreContext(), params);
  }

  override async alarm(_alarmInfo?: AlarmInvocationInfo): Promise<void> {
    await this.runConsolidation("alarm");
  }
}
