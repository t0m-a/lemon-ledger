/**
 * MCP tool registry for Lemon Ledger v0.1.
 * Registers all 12 tools in strict alphabetical order for deterministic schema
 * serialization and KV-cache prefix alignment across any MCP client.
 */

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ContentPolicyError, GENERIC_CONTENT_POLICY_MESSAGE } from "../denylist";
import type {
  ForgetMemoryParams,
  HybridRecallParams,
  LedgerServiceContract,
  OvernightDiffParams,
  QueryEventLogParams,
  RecordOutcomeParams,
  RememberFactParams,
  ResolveConflictParams,
  SearchGraphParams,
  ValidateMemoryParams
} from "../types";

export const MCP_TOOL_NAMES = [
  "bulk_remember",
  "forget_memory",
  "get_ledger_health",
  "get_overnight_diff",
  "hybrid_recall",
  "log_decision",
  "log_episodic_event",
  "query_event_log",
  "record_outcome",
  "remember_fact",
  "resolve_conflict",
  "search_graph",
  "validate_memory"
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

const memoryTypeSchema = z
  .enum(["semantic", "procedural", "episodic_summary"])
  .describe("Classification of the memory entry.");

const entityTypeSchema = z
  .enum(["device", "service", "domain", "project", "concept", "person"])
  .describe("Knowledge graph node category.");

const graphTripleInputSchema = z.object({
  subjectId: z
    .string()
    .min(1)
    .describe("Unique slug or identifier for the subject entity (e.g. 'service:api')."),
  subjectName: z
    .string()
    .optional()
    .describe("Human-readable canonical name for the subject entity."),
  subjectType: entityTypeSchema.optional(),
  relation: z
    .string()
    .min(1)
    .describe("Directed relationship label (e.g. 'ROUTES_TO', 'DEPENDS_ON')."),
  objectId: z
    .string()
    .min(1)
    .describe("Unique slug or identifier for the object entity."),
  objectName: z
    .string()
    .optional()
    .describe("Human-readable canonical name for the object entity."),
  objectType: entityTypeSchema.optional(),
  weight: z
    .number()
    .finite()
    .positive()
    .optional()
    .describe("Relative edge weight (> 0, defaults to 1.0).")
});

const rememberFactFields = {
  id: z
    .string()
    .optional()
    .describe("Optional explicit memory ID for deterministic updates."),
  namespace: z
    .string()
    .optional()
    .describe("Target tenant namespace; omitted values use configured routing rules or default namespace."),
  memoryType: memoryTypeSchema.optional(),
  title: z
    .string()
    .min(1)
    .describe("Concise descriptive title for the memory."),
  content: z
    .string()
    .min(1)
    .describe("Full fact, procedure, or context content to store."),
  summary: z
    .string()
    .optional()
    .describe("Optional short summary used in compact context views."),
  sourceUri: z
    .string()
    .optional()
    .describe("Optional source reference URI, repository path, or document link."),
  importance: z
    .number()
    .finite()
    .min(0)
    .max(1)
    .optional()
    .describe("Importance weight in [0, 1] (defaults to 0.5)."),
  confidence: z
    .number()
    .finite()
    .min(0)
    .max(1)
    .optional()
    .describe("Confidence score in [0, 1] (defaults to 1.0)."),
  metadata: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Optional structured key-value metadata JSON."),
  sourceEventIds: z
    .array(z.number().int().positive())
    .max(200)
    .optional()
    .describe("Optional L2 episodic_logs.log_id provenance lineage IDs backing this memory."),
  triples: z
    .array(graphTripleInputSchema)
    .optional()
    .describe("Optional knowledge graph triples linked to this memory as evidence."),
  clientId: z
    .string()
    .optional()
    .describe("Optional caller client identifier for audit attribution.")
};

const rememberFactInputSchema = z.object(rememberFactFields);

function formatToolSuccess(result: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(result, null, 2)
      }
    ]
  };
}

function formatToolError(err: unknown) {
  const message =
    err instanceof ContentPolicyError
      ? GENERIC_CONTENT_POLICY_MESSAGE
      : err instanceof Error
        ? err.message
        : String(err);
  return {
    content: [
      {
        type: "text" as const,
        text: message
      }
    ],
    isError: true
  };
}

async function runTool(fn: () => Promise<unknown>) {
  try {
    const result = await fn();
    return formatToolSuccess(result);
  } catch (err) {
    return formatToolError(err);
  }
}

/**
 * Registers all 12 Lemon Ledger MCP tools in strict alphabetical order.
 */
export function registerLedgerTools(
  server: McpServer,
  service: LedgerServiceContract,
  defaultClientId?: string
): void {
  const pickClientId = (explicit?: string): string | undefined =>
    explicit?.trim() ? explicit : defaultClientId;

  // 1. bulk_remember
  server.registerTool(
    "bulk_remember",
    {
      title: "Bulk Remember Facts",
      description:
        "Store multiple semantic or procedural memories and optional knowledge graph triples in a single batch call.",
      inputSchema: z.object({
        items: z
          .array(rememberFactInputSchema)
          .max(100)
          .describe("Array of memory entries to store sequentially (max 100 items per call)."),
        clientId: z
          .string()
          .optional()
          .describe("Default client identifier applied to items without an explicit clientId.")
      })
    },
    async (args) =>
      runTool(() =>
        service.bulkRemember({
          items: args.items as RememberFactParams[],
          clientId: pickClientId(args.clientId)
        })
      )
  );

  // 2. forget_memory
  server.registerTool(
    "forget_memory",
    {
      title: "Forget Memory",
      description:
        "Soft-retire (reversible via rollback) or permanently delete a stored memory and optionally retire its linked graph edges.",
      inputSchema: z.object({
        memoryId: z
          .string()
          .min(1)
          .describe("Identifier of the memory record to retire or delete."),
        mode: z
          .enum(["soft_retire", "hard_delete"])
          .optional()
          .describe("Retirement mode: 'soft_retire' (default) or 'hard_delete'."),
        reason: z
          .string()
          .optional()
          .describe("Optional human-readable reason for retiring or deleting the memory."),
        retireLinkedEdges: z
          .boolean()
          .optional()
          .describe("Whether to expire non-protected knowledge graph edges backed by this memory (defaults to true)."),
        clientId: z
          .string()
          .optional()
          .describe("Optional caller client identifier for audit attribution.")
      })
    },
    async (args) =>
      runTool(() =>
        service.forgetMemory({
          ...(args as ForgetMemoryParams),
          clientId: pickClientId(args.clientId)
        })
      )
  );

  // 3. get_ledger_health
  server.registerTool(
    "get_ledger_health",
    {
      title: "Get Ledger Health",
      description:
        "Retrieve ledger metrics, table counts, per-namespace active memory totals, observed clients, and consolidation alarm status.",
      inputSchema: z.object({})
    },
    async () => runTool(() => service.getLedgerHealth())
  );

  // 4. get_overnight_diff
  server.registerTool(
    "get_overnight_diff",
    {
      title: "Get Overnight Diff",
      description:
        "Inspect recent memory mutations, consolidation digests, active ADRs, and pending contradiction counts within a lookback window.",
      inputSchema: z.object({
        hours: z
          .number()
          .min(0)
          .optional()
          .describe("Lookback window in hours (defaults to 24)."),
        clientId: z
          .string()
          .optional()
          .describe("Optional filter restricting mutations to a specific client identifier."),
        namespace: z
          .string()
          .optional()
          .describe("Optional namespace filter for mutations, decisions, and pending conflicts."),
        memoryId: z
          .string()
          .optional()
          .describe("Optional filter restricting mutations to a specific memory ID."),
        operation: z
          .enum(["ALL", "INSERT", "UPDATE", "DELETE", "CONSOLIDATE", "ROLLBACK"])
          .optional()
          .describe("Optional mutation operation filter (defaults to 'ALL')."),
        excludeDaemons: z
          .boolean()
          .optional()
          .describe("When true, omits automated consolidation and daemon mutations."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Maximum number of mutation rows to return (1-500, defaults to 100).")
      })
    },
    async (args) => runTool(() => service.getOvernightDiff(args as OvernightDiffParams))
  );

  // 5. hybrid_recall
  server.registerTool(
    "hybrid_recall",
    {
      title: "Hybrid Recall",
      description:
        "Retrieve token-budgeted context combining FTS5 lexical search, Vectorize semantic similarity, RRF fusion, cross-encoder reranking, graph expansion, and active ADRs.",
      inputSchema: z.object({
        query: z
          .string()
          .describe("Natural-language or keyword query to retrieve relevant ledger context."),
        namespace: z
          .string()
          .optional()
          .describe("Namespace scope to search alongside 'global'."),
        tokenBudget: z
          .number()
          .int()
          .min(0)
          .max(64000)
          .optional()
          .describe("Maximum estimated token budget for the compiled XML context (0 to 64000, defaults to 4000)."),
        halfLifeDays: z
          .number()
          .positive()
          .optional()
          .describe("Temporal recency decay half-life in days."),
        topK: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum number of memory candidates to rank before budget trimming (1 to 50)."),
        explain: z
          .boolean()
          .optional()
          .describe("Include per-candidate lexical, vector, RRF, rerank, decay, and final score breakdowns."),
        maxHops: z
          .number()
          .int()
          .min(1)
          .max(2)
          .optional()
          .describe("Maximum knowledge graph expansion depth (1 or 2)."),
        packingOrder: z
          .enum(["u_shaped", "descending"])
          .optional()
          .describe("Context compiler ordering: 'u_shaped' (default) or 'descending'."),
        minConfidence: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe("Minimum confidence threshold in [0, 1] for returned memories."),
        readOnly: z
          .boolean()
          .optional()
          .describe("When true, skips incrementing access_count and last_accessed_at.")
      })
    },
    async (args) => runTool(() => service.hybridRecall(args as HybridRecallParams))
  );

  // 6. log_decision
  server.registerTool(
    "log_decision",
    {
      title: "Log Architectural Decision",
      description:
        "Record an immutable Architectural Decision Record (ADR) with optional superseding of an earlier ADR.",
      inputSchema: z.object({
        decisionId: z
          .string()
          .optional()
          .describe("Optional explicit ADR identifier."),
        namespace: z
          .string()
          .optional()
          .describe("Target namespace for the decision."),
        title: z
          .string()
          .min(1)
          .describe("Short title summarizing the decision."),
        decision: z
          .string()
          .min(1)
          .describe("Concrete rule or architectural choice being established."),
        rationale: z
          .string()
          .min(1)
          .describe("Reasoning, constraints, and trade-offs behind the decision."),
        supersedes: z
          .string()
          .optional()
          .describe("Optional ID of an existing active ADR superseded by this decision."),
        sourceEventIds: z
          .array(z.number().int().positive())
          .max(200)
          .optional()
          .describe("Optional L2 episodic_logs.log_id provenance lineage IDs backing this decision."),
        clientId: z
          .string()
          .optional()
          .describe("Optional caller client identifier for attribution.")
      })
    },
    async (args) =>
      runTool(() =>
        service.logDecision({
          ...args,
          clientId: pickClientId(args.clientId)
        })
      )
  );

  // 7. log_episodic_event
  server.registerTool(
    "log_episodic_event",
    {
      title: "Log Episodic Event",
      description:
        "Buffer a session milestone or observation for nocturnal sleep-cycle consolidation and ensure the consolidation alarm is scheduled.",
      inputSchema: z.object({
        sessionId: z
          .string()
          .min(1)
          .describe("Session identifier grouping related episodic events."),
        clientId: z
          .string()
          .optional()
          .describe("Optional caller client identifier for attribution."),
        eventType: z
          .enum([
            "tool_call",
            "observation",
            "checkpoint",
            "architecture_review",
            "bug_resolution",
            "error_resolution"
          ])
          .describe("Category of the episodic event."),
        payload: z
          .string()
          .trim()
          .min(1)
          .describe("Non-empty event summary or technical observation.")
      })
    },
    async (args) =>
      runTool(() =>
        service.logEpisodicEvent({
          ...args,
          clientId: pickClientId(args.clientId)
        })
      )
  );

  // 8. query_event_log
  server.registerTool(
    "query_event_log",
    {
      title: "Query Event Log (Read-Only L2)",
      description:
        "Inspect the immutable L2 episodic event store using read-only describe, FTS5 search, log_id window, or guarded SELECT SQL modes.",
      inputSchema: z.object({
        mode: z
          .enum(["describe", "search", "window", "sql"])
          .describe("L2 drill-down mode: 'describe', 'search', 'window', or read-only 'sql'."),
        query: z
          .string()
          .optional()
          .describe("FTS5 search query string for mode 'search'."),
        logId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Center episodic log_id for mode 'window'."),
        windowRadius: z
          .number()
          .int()
          .min(0)
          .max(50)
          .optional()
          .describe("Number of neighboring log_ids before and after logId in mode 'window' (0-50, defaults to 5)."),
        sessionId: z
          .string()
          .optional()
          .describe("Optional session_id filter for mode 'search' or 'window'."),
        clientId: z
          .string()
          .optional()
          .describe("Optional client_id filter for mode 'search'."),
        eventType: z
          .enum([
            "tool_call",
            "observation",
            "checkpoint",
            "architecture_review",
            "bug_resolution",
            "error_resolution"
          ])
          .optional()
          .describe("Optional event_type filter for mode 'search'."),
        sql: z
          .string()
          .optional()
          .describe("Single read-only SELECT or WITH SQL statement for mode 'sql' (executed with PRAGMA query_only = ON)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum rows or events to return for 'search' or 'sql' (1-100, defaults to 20).")
      })
    },
    async (args) => runTool(() => service.queryEventLog(args as QueryEventLogParams))
  );

  // 9. record_outcome
  server.registerTool(
    "record_outcome",
    {
      title: "Record Task Outcome",
      description:
        "Record a verified task outcome linked to cited memory IDs with optional feedback and episodic logging.",
      inputSchema: z.object({
        outcomeId: z
          .string()
          .optional()
          .describe("Optional explicit outcome identifier."),
        sessionId: z
          .string()
          .min(1)
          .describe("Session identifier for the task execution."),
        namespace: z
          .string()
          .optional()
          .describe("Target namespace for the outcome record."),
        taskType: z
          .string()
          .min(1)
          .describe("Category of task performed (e.g. 'bugfix', 'refactor', 'investigation')."),
        query: z
          .string()
          .min(1)
          .describe("Original task goal or retrieval query."),
        status: z
          .enum(["success", "partial", "failure", "abandoned"])
          .describe("Final outcome status of the task."),
        resultSummary: z
          .string()
          .min(1)
          .describe("Summary of what succeeded, failed, or was verified."),
        failedAttempts: z
          .string()
          .optional()
          .describe("Optional notes on failed approaches encountered along the way."),
        citedMemoryIds: z
          .array(z.string())
          .optional()
          .describe("Memory IDs relied upon during the task."),
        verifier: z
          .string()
          .optional()
          .describe("Identifier of the check, test suite, or reviewer that verified the outcome."),
        evidenceUri: z
          .string()
          .optional()
          .describe("Optional URI linking to test output, commit, or artifact."),
        operatorFeedback: z
          .number()
          .int()
          .min(-1)
          .max(1)
          .optional()
          .describe("Optional ternary feedback score: -1 (negative), 0 (neutral), or 1 (positive)."),
        clientId: z
          .string()
          .optional()
          .describe("Optional caller client identifier for attribution."),
        logEpisodic: z
          .boolean()
          .optional()
          .describe("When true, also records a matching episodic event for consolidation.")
      })
    },
    async (args) =>
      runTool(() =>
        service.recordOutcome({
          ...(args as RecordOutcomeParams),
          clientId: pickClientId(args.clientId)
        })
      )
  );

  // 9. remember_fact
  server.registerTool(
    "remember_fact",
    {
      title: "Remember Fact",
      description:
        "Persist or update a semantic or procedural memory with vector indexing, mutation audit logging, and optional knowledge graph triples.",
      inputSchema: rememberFactInputSchema
    },
    async (args) =>
      runTool(() =>
        service.rememberFact({
          ...(args as RememberFactParams),
          clientId: pickClientId(args.clientId)
        })
      )
  );

  // 10. resolve_conflict
  server.registerTool(
    "resolve_conflict",
    {
      title: "Resolve Memory Conflict",
      description:
        "List, audit, or resolve contradictions in the triage queue using list, audit, keep, supersede, merge, or dismiss.",
      inputSchema: z.object({
        action: z
          .enum(["list", "audit", "keep", "supersede", "merge", "dismiss"])
          .describe("Triage action: 'list' conflicts, 'audit' recent memories for contradictions, or resolve via keep/supersede/merge/dismiss."),
        conflictId: z
          .number()
          .int()
          .optional()
          .describe("Numeric identifier of the conflict row in memory_conflicts (required for keep, supersede, merge, dismiss)."),
        mergedContent: z
          .string()
          .optional()
          .describe("Optional merged content override when action is 'merge'."),
        status: z
          .enum(["pending", "resolved", "all"])
          .optional()
          .describe("Optional conflict status filter when action is 'list' (defaults to 'pending')."),
        namespace: z
          .string()
          .optional()
          .describe("Optional namespace filter for 'list' or 'audit'."),
        hours: z
          .number()
          .positive()
          .optional()
          .describe("Optional lookback window in hours when action is 'audit' (defaults to 24)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional max rows for 'list' or 'audit'."),
        clientId: z
          .string()
          .optional()
          .describe("Optional caller client identifier for audit attribution.")
      })
    },
    async (args) =>
      runTool(async () => {
        if (args.action === "list") {
          if (!service.getConflicts) {
            throw new Error("Conflict listing is not supported by this ledger service.");
          }
          const conflicts = await service.getConflicts({
            status: args.status,
            namespace: args.namespace,
            limit: args.limit
          });
          return {
            action: "list",
            count: conflicts.length,
            conflicts
          };
        }
        if (args.action === "audit") {
          if (!service.auditContradictions) {
            throw new Error("Contradiction auditing is not supported by this ledger service.");
          }
          const auditResult = await service.auditContradictions({
            namespace: args.namespace,
            hours: args.hours,
            limit: args.limit
          });
          return {
            action: "audit",
            ...auditResult
          };
        }
        if (typeof args.conflictId !== "number" || !Number.isInteger(args.conflictId)) {
          throw new Error(`conflictId is required for resolve_conflict action '${args.action}'.`);
        }
        return service.resolveConflict({
          conflictId: args.conflictId,
          action: args.action,
          mergedContent: args.mergedContent,
          clientId: pickClientId(args.clientId)
        } as ResolveConflictParams);
      })
  );

  // 11. search_graph
  server.registerTool(
    "search_graph",
    {
      title: "Search Knowledge Graph",
      description:
        "Inspect active temporal knowledge graph entities and directed relationships up to 2 hops.",
      inputSchema: z.object({
        entities: z
          .array(z.string())
          .optional()
          .describe("Optional seed entity slugs or names; when omitted returns top active edges by salience."),
        relation: z
          .string()
          .optional()
          .describe("Optional relation filter (case-insensitive)."),
        namespace: z
          .string()
          .optional()
          .describe("Namespace scope alongside 'global'."),
        maxHops: z
          .number()
          .int()
          .min(1)
          .max(2)
          .optional()
          .describe("Traversal depth: 1 or 2 hops (defaults to 2)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of edges to return (1-100, defaults to 30).")
      })
    },
    async (args) => runTool(() => service.searchGraph(args as SearchGraphParams))
  );

  // 12. validate_memory
  server.registerTool(
    "validate_memory",
    {
      title: "Validate Memory",
      description:
        "Confirm, weaken, or invalidate an existing memory with empirical evidence and calibrate its confidence score.",
      inputSchema: z.object({
        memoryId: z
          .string()
          .min(1)
          .describe("Identifier of the memory record being validated."),
        verdict: z
          .enum(["confirmed", "weakened", "invalid"])
          .describe("Empirical validation verdict."),
        evidenceUri: z
          .string()
          .optional()
          .describe("Optional URI referencing supporting verification evidence."),
        notes: z
          .string()
          .optional()
          .describe("Optional validation notes or observation details."),
        observedAt: z
          .number()
          .int()
          .optional()
          .describe("Optional Unix epoch timestamp (seconds) when the evidence was observed."),
        autoRetireOnInvalid: z
          .boolean()
          .optional()
          .describe("When true and verdict is 'invalid', soft-retires the memory automatically."),
        clientId: z
          .string()
          .optional()
          .describe("Optional caller client identifier for attribution.")
      })
    },
    async (args) =>
      runTool(() =>
        service.validateMemory({
          ...(args as ValidateMemoryParams),
          clientId: pickClientId(args.clientId)
        })
      )
  );
}
