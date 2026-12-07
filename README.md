<div align="center">

# Lemon Ledger

**Model-agnostic persistent memory and active context ledger for AI coding agents on Cloudflare Edge.**

[![Release](https://img.shields.io/badge/release-v0.4.0-f5c518?style=flat-square&logo=github)](https://github.com/t0m-a/lemon-ledger/releases/tag/v0.4.0)
[![Phase](https://img.shields.io/badge/phase-v0.4.0%20Hybrid%20Federation-2ea44f?style=flat-square)](https://lemonledger.dev/health)
[![License](https://img.shields.io/badge/license-Apache--2.0%20%2F%20MIT-blue?style=flat-square)](./LICENSE-APACHE)
[![MCP](https://img.shields.io/badge/protocol-MCP%20Streamable%20HTTP-6f42c1?style=flat-square)](https://modelcontextprotocol.io)

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflareworkers&logoColor=white)](https://workers.cloudflare.com/)
[![Durable Objects](https://img.shields.io/badge/Durable%20Objects-SQLite%20%2B%20FTS5-F38020?style=flat-square&logo=sqlite&logoColor=white)](https://developers.cloudflare.com/durable-objects/)
[![Vectorize](https://img.shields.io/badge/Cloudflare-Vectorize%20bge--m3-F38020?style=flat-square&logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/vectorize/)
[![Workers AI](https://img.shields.io/badge/Inference-Workers%20AI%20%7C%20OpenAI%20%7C%20Anthropic-0ea5e9?style=flat-square)](https://developers.cloudflare.com/workers-ai/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Zod](https://img.shields.io/badge/Zod-v4-3E67B1?style=flat-square&logo=zod&logoColor=white)](https://zod.dev/)

[Live Edge Endpoint (`lemonledger.dev`)](https://lemonledger.dev/health) · [Architecture](#architecture) · [13 MCP Tools](#13-tool-mcp-surface) · [5-Minute Deploy](#5-minute-self-hosted-deployment) · [Connect Clients](#connecting-mcp-clients) · [Roadmap](#4-milestone-rollout)

</div>

---

## Why Lemon Ledger?

Most AI memory tools are passive vector dumps that silently accumulate stale facts, contradict architectural decisions, and lock you into a single IDE or LLM provider.

**Lemon Ledger** treats agent memory as an **auditable, single-tenant state ledger** running inside one **Cloudflare Durable Object** (`LemonLedgerDO`). It gives **Claude Code, Cursor, Windsurf, Gemini CLI, Codex, OpenCode**, and any Streamable HTTP MCP client one shared cognitive backbone with:

* **Zero Vendor Lock-In (Client + Server):** Standard Streamable HTTP MCP on the client side, paired with a pluggable server-side LLM adapter (**Cloudflare Workers AI** out of the box with zero external API keys, or switchable to **OpenAI-compatible** and **Anthropic** endpoints).
* **CQRS Event-Sourced Memory Hierarchy (`L0` / `L1` / `L2`):**
  * **L0 — Hot Context Cache & Proactive Normative Layer:** Relevance-ranked immutable Architectural Decision Records (ADRs, `<= 25%` budget), `get_overnight_diff` session hydration, and semantic contradiction invalidation (`memory_conflicts`).
  * **L1 — Hybrid Semantic & Relational Projection Index:** Co-locates Durable Object **SQLite + FTS5 (weighted BM25)**, **Cloudflare Vectorize (`bge-m3` 1024-dim)**, **1 to 2-hop temporal Knowledge Graph**, **Reciprocal Rank Fusion (RRF)** with synaptic `accessBoost` & spaced-repetition half-life extension, **Stage-2 cross-encoder reranking (`bge-reranker-base`)**, and a **token-budgeted U-shaped `<ledger_context>` XML compiler**.
  * **L2 — Tier-2 Immutable Event Store (Lossless Source of Truth):** Append-only `episodic_logs`, FTS5 `episodic_logs_fts`, and before/after `memory_mutations` audit ledger with strict lossless LIFO rollback, guarded **L2 Event-Log Drill-Down (`query_event_log` under `PRAGMA query_only = ON` + `EXPLAIN QUERY PLAN` table allowlist)**, **indexed L0/L1 → L2 Provenance Lineage (`source_event_ids` on `memories` and `decisions`, rendered in `<ledger_context>`)**, and **Closed-Loop Outcome-Calibrated Consolidation** (`outcome_failure_audit` staging + conservative verified-outcome confidence calibration).
* **Active Memory Governance:** Immutable ADRs with superseding chains, semantic contradiction detection & triage (`list | audit | keep | supersede | merge | dismiss`), task outcome & failed-attempt tracking, evidence-backed confidence validation, before/after mutation diffs with strict LIFO rollback, and automated nocturnal consolidation (`DurableObject.alarm()`).
* **5-Minute Minimal Footprint:** Requires only Workers, Durable Objects (SQLite), Vectorize, and Workers AI by default. Cloudflare Queues (`LEDGER_QUEUE`) are strictly opt-in with automatic synchronous fallback when unbound.

---

## Architecture

```mermaid
flowchart LR
    CLIENTS["MCP Clients<br/>Claude Code · Cursor · Windsurf<br/>Gemini CLI · Codex · OpenCode"]
    WORKER["Cloudflare Worker (src/index.ts)<br/>Fail-Closed Bearer Auth · Security Headers<br/>POST /mcp · GET /health · Optional Queue Consumer"]
    DO["LemonLedgerDO (src/ledger-do.ts)<br/>12-Table SQLite + FTS5 · Temporal KG<br/>ADRs · Triage · Outcomes · LIFO Rollback · Alarm"]
    VEC["Cloudflare Vectorize<br/>bge-m3 (1024-dim Cosine)"]
    AI["Pluggable LLM & Reranker<br/>Workers AI (default) · OpenAI-Compat · Anthropic"]
    QUEUE["Optional LEDGER_QUEUE<br/>(Automatic Sync Fallback When Unbound)"]

    CLIENTS -->|"Streamable HTTP MCP<br/>Bearer + X-Ledger-Client-Id"| WORKER
    WORKER -->|"Durable Object RPC"| DO
    DO --> VEC
    DO --> AI
    DO -.->|"Opt-In Async Jobs"| QUEUE
    QUEUE -.->|"queue() Batch Consumer"| WORKER
```

### Hybrid Retrieval & Context Compilation Pipeline

1. **Lexical Channel:** Safe FTS5 query tokenization + weighted BM25 (`title=10`, `summary=5`, `content=1`) with exponential recency decay.
2. **Semantic Channel:** `@cf/baai/bge-m3` 1024-dim cosine similarity across target namespace + `global`.
3. **Graph Expansion:** 1 to 2-hop active Knowledge Graph subgraph traversal (`valid_until IS NULL`) weighted by entity PageRank salience.
4. **Fusion & Reranking:** Weighted Reciprocal Rank Fusion (RRF) -> Stage-2 `@cf/baai/bge-reranker-base` cross-encoder reranking -> importance & epistemic confidence scaling (with optional `explain: true` per-candidate score decomposition).
5. **U-Shaped `<ledger_context>` Compiler:** Packs active ADRs, KG triples, and highest-signal memories at the primacy/recency edges of the context window under a strict token budget.

---

## 13-Tool MCP Surface

All 13 tools are registered in **strict alphabetical order** for deterministic JSON Schema serialization and downstream KV-cache prefix alignment:

| # | Tool | Purpose |
| :-: | :--- | :--- |
| 1 | `bulk_remember` | Sequential batch ingest (up to 100 items/call) with vector indexing, L2 provenance IDs, and KG triples |
| 2 | `forget_memory` | Reversible `soft_retire` or permanent `hard_delete` with protected-entity edge guards and audit log |
| 3 | `get_ledger_health` | Table counts, namespace stats, observed clients, active LLM provider, queue status, and consolidation alarm |
| 4 | `get_overnight_diff` | Morning session hydration: before/after mutation diffs, consolidation digests, active ADRs, and pending conflicts |
| 5 | `hybrid_recall` | Token-budgeted hybrid FTS5 + Vectorize + KG + RRF + reranked `<ledger_context>` with L2 provenance & optional `explain` |
| 6 | `log_decision` | Immutable Architectural Decision Records (ADRs) with atomic `supersedes` chaining and L2 `sourceEventIds` |
| 7 | `log_episodic_event` | Session milestone buffer feeding `episodic_logs_fts` and the nocturnal `alarm()` sleep cycle |
| 8 | `query_event_log` | Read-only L2 Tier-2 Event Store drill-down (`describe`, FTS5 `search`, `window` ±radius, guarded `sql`) |
| 9 | `record_outcome` | Structured task outcome & failed-attempt ledger with conservative verified confidence calibration and closed-loop `outcome_failure_audit` staging |
| 10 | `remember_fact` | Semantic/procedural fact upsert with declarative namespace routing, L2 `sourceEventIds`, Vectorize sync, and KG triples |
| 11 | `resolve_conflict` | List, audit, or triage semantic contradictions & failure audits (`list`, `audit`, `keep`, `supersede`, `merge`, `dismiss`) |
| 12 | `search_graph` | 1 to 2-hop Knowledge Graph neighborhood lookup with relation and namespace filters |
| 13 | `validate_memory` | Evidence-backed confirmation, monotone weakening, or invalidation (with optional auto-retire) |

---

## Security & Operational Hardening

* **Fail-Closed Auth:** `POST /mcp` requires a configured `MCP_BEARER_TOKEN` verified via constant-time SHA-256 digest comparison (`503` if unset/blank, `401` on missing/invalid token, `405` on non-`POST`, `413` above `2 MiB`).
* **HTTP Security Headers:** Every response (`/health`, `/mcp`, and error routes) includes `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'`, and `Referrer-Policy: no-referrer`.
* **Minimal Public Liveness:** Unauthenticated `GET /health` returns `{ ok, status, version }` with zero DO queries or internal data exposure; Bearer-authenticated `GET /health` returns full `LedgerHealthResult`.
* **Safe Regex, L2 SQL & Content Policy Guard:** Static ReDoS validator (rejecting nested quantifiers, quantified alternations, overlapping/sibling unbounded quantifiers, and backreferences), cached `CONTENT_DENYLIST_B64` patterns with full-payload overlapping 64 KB chunked scanning and redacted MCP client errors, guarded `query_event_log` SQL mode (`PRAGMA query_only = ON`, `EXPLAIN QUERY PLAN` L2 table allowlist, no comma-joins/quoted tables, `<= 1` JOIN, 128 KB byte cap), plus `https://` enforcement on `LLM_API_BASE` (with explicit `ALLOW_INSECURE_LLM_BASE=true` opt-out for local HTTP endpoints) and 30s `AbortSignal.timeout`.
* **Governance, Platform Limits & Async Resilience:** Strict lossless LIFO `rollbackMutation` (restoring `namespace`, `memory_type`, `metadata_json`, `source_uri`, `source_event_ids_json`, and re-pending `episodic_logs` on `CONSOLIDATE` rollback), single-flight consolidation with transactional `consolidated = 0` claiming, Cloudflare Vectorize `topK <= 50` (`returnMetadata: "none"`) and DO SQLite `json_each` hydration (3 bound parameters), idempotent at-least-once `LEDGER_QUEUE` job claiming with automatic sync fallback, stale-vector eviction on embedding failures, and content-policy quarantine during consolidation to prevent head-of-line stalling.

---

## 5-Minute Self-Hosted Deployment

```bash
# 1. Clone and install
git clone https://github.com/t0m-a/lemon-ledger.git
cd lemon-ledger
npm install

# 2. Copy local config template (wrangler.jsonc is gitignored)
cp wrangler.example.jsonc wrangler.jsonc
# Optional: uncomment "routes" in wrangler.jsonc to attach a custom domain

# 3. Provision Vectorize index (1024-dim cosine for bge-m3) and encrypted Bearer secret
npx wrangler vectorize create lemon-ledger-bge-m3 --dimensions=1024 --metric=cosine
npx wrangler secret put MCP_BEARER_TOKEN

# 4. Typecheck and deploy
npm run typecheck
npm run deploy
```

> **Encrypted Secrets Only:** Never hardcode `MCP_BEARER_TOKEN` or `LLM_API_KEY` in `wrangler.jsonc` `vars`. Always provision them via `npx wrangler secret put`. To switch server-side consolidation from default Workers AI to OpenAI-compatible or Anthropic, set `LLM_PROVIDER`, `LLM_MODEL`, and an `https://` `LLM_API_BASE` in `vars` and run `npx wrangler secret put LLM_API_KEY`.

Verify your live deployment:

```bash
# Public liveness (200 minimal payload, no internal state)
curl -s https://your-domain.example/health

# Fail-closed check (must return 401 Unauthorized)
curl -i -X POST https://your-domain.example/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# Authenticated full ledger health
curl -s https://your-domain.example/health \
  -H "Authorization: Bearer YOUR_MCP_BEARER_TOKEN"
```

---

## Connecting MCP Clients

Point any Streamable HTTP MCP client at `https://<your-domain>/mcp` with `Authorization: Bearer <MCP_BEARER_TOKEN>` and an optional `X-Ledger-Client-Id` header for per-agent audit attribution:

**Claude Code:**
```bash
claude mcp add --transport http lemon-ledger https://your-domain.example/mcp \
  --header "Authorization: Bearer YOUR_MCP_BEARER_TOKEN" \
  --header "X-Ledger-Client-Id: claude-code"
```

**Cursor / Windsurf / Antigravity / Generic MCP JSON:**
```json
{
  "mcpServers": {
    "lemon-ledger": {
      "url": "https://your-domain.example/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_BEARER_TOKEN",
        "X-Ledger-Client-Id": "cursor"
      }
    }
  }
}
```

---

## Module Layout (`src/`)

```text
src/
├── index.ts                  # Worker router: POST /mcp, GET /health, timing-safe auth, security headers, queue()
├── ledger-do.ts              # LemonLedgerDO facade implementing LedgerServiceContract + alarm()
├── config.ts                 # Declarative tenant config, namespace routing, protected entity & ReDoS guards
├── schema.ts                 # 12-table DO SQLite DDL + FTS5 triggers + weighted BM25 & 1-2 hop KG SQL
├── types.ts                  # Shared Env, DTOs, LlmProvider, and LedgerServiceContract interfaces
├── llm-provider.ts           # Pluggable LLM adapter (workers_ai default | openai_compatible | anthropic)
├── denylist.ts               # Cached opt-in CONTENT_DENYLIST_B64 guard (overlapping 64 KB chunk scan, redacted errors)
├── version.ts                # Semantic version & MCP server identity ("lemon-ledger-mcp")
├── mcp/
│   └── tools.ts              # All 13 MCP tools registered alphabetically with strict Zod v4 schemas
├── modules/
│   ├── dashboard/            # [v0.2] 4-tab Cognitive Dashboard (/dashboard, /mcp?ui=1, /mcp?noc=<action>)
│   │   ├── index.ts          # Barrel exports
│   │   ├── routes.ts         # WAF-safe AJAX multiplexer (19 actions), HTML shell & SVG favicon handlers
│   │   ├── template.ts       # 4-tab HTML shell + native <dialog> inspection modal + FOUC guard
│   │   ├── styles.ts         # System-aware Swiss Light & Dark Mode (light-dark() + @supports fallback)
│   │   └── client-script.ts  # XSS-safe UI controller, Top-2/Top-3 folds, KG canvas, L2 & Tab 4 reassignment
│   ├── oauth/                # [v0.3] Opt-in OAuth 2.1 + PKCE / OIDC connector & CORS/Origin allowlist
│   │   ├── index.ts          # Barrel exports
│   │   ├── config.ts         # Multi-client redirect presets (claude/chatgpt/gemini/loopback), CORS & dual-key config
│   │   ├── tokens.ts         # HMAC-SHA256 signed tokens (lstate/lcode/lat/lrt), PKCE S256, KV jti revocation & rate-limit
│   │   ├── oidc.ts           # Generic OIDC discovery & RS256/ES256 JWKS verification + /userinfo fallback
│   │   └── routes.ts         # RFC 9728/8414/7591/7009 endpoints, CORS preflight & PSK/OAuth privilege boundary
│   └── federation/           # [v0.4] Opt-in Hybrid Cloud-to-LAN & Tier-2 Archive Federation
│       ├── index.ts          # Barrel exports
│       ├── config.ts         # Opt-in ARCHIVE_DB / ARCHIVE_VECTOR_INDEX / sync config & safe SQL identifiers
│       ├── archive.ts        # Tier-2 D1 FTS5 + secondary Vectorize retrieval, 4-way RRF fusion & D1 schema DDL
│       ├── sync.ts           # Incremental Cloud-to-LAN batch ingestion (ledger/archive/both), denylist & pruning
│       └── routes.ts         # PSK-only /federation/status, /federation/sync & /federation/archive/init endpoints
templates/
└── local-sync/               # [v0.4] Generic zero-dependency local Markdown & Qdrant sync daemon template
    ├── sync-daemon.mjs       # Heading-aware Markdown chunker, Qdrant scroll adapter, incremental diff & HTTPS pusher
    ├── sync.config.example.json
    ├── archive-d1-schema.sql # Ready-to-run Cloudflare D1 archive_docs + archive_fts schema
    └── README.md
└── core/
    ├── dashboard-ops.ts      # Dashboard snapshot, L2-filtered paginated explorer, atomic namespace reassignment
    ├── event-log.ts          # L2 Tier-2 Event Store drill-down (describe/search/window/guarded sql) & provenance helpers
    ├── storage.ts            # Memory CRUD, idempotent migrations, Vectorize sync + stale-vector eviction, soft/hard delete
    ├── retrieval.ts          # Safe FTS5 + weighted BM25 + Vectorize + RRF + bge-reranker-base + explain
    ├── graph.ts              # Temporal entities/edges, protected-entity guard, 1-2 hop expansion & search
    ├── context-compiler.ts   # Token-budgeted U-shaped & descending <ledger_context> XML compiler with L2 provenance
    ├── governance.ts         # Immutable ADRs, contradiction triage, outcome calibration, validations, diffs & lossless LIFO rollback
    ├── consolidation.ts      # Single-flight nocturnal alarm() sleep cycle, failure-audit sweep, PageRank, decay & quarantine
    └── jobs.ts               # Idempotent async_jobs runner (reindex_memories, text_replace_cross_layer) + sync fallback
```

---

## 4-Milestone Rollout

- [x] **Phase 0 — Bootstrap:** Brand (`Lemon Ledger`), domain (`lemonledger.dev`), dual `Apache-2.0 / MIT` license, and clean-room repository initialization
- [x] **Phase 1 — `v0.1.0` Core Cognitive Engine & Live Edge Deployment:** `LemonLedgerDO`, 12-table DO SQLite + FTS5 + Vectorize `bge-m3` + 1–2 hop KG + RRF + Cross-Encoder Reranker + `<ledger_context>`, all 12 MCP tools, contradiction triage, outcomes/validations, mutation diffs & LIFO rollback, nocturnal consolidation, pluggable LLM adapter, opt-in Queues with sync fallback, full security/integrity hardening, and live production deployment on `https://lemonledger.dev`
- [x] **Phase 1.1 — `v0.1.x` L2 Event-Log Drill-Down, Provenance Lineage & Closed-Loop Consolidation:** **Tier-2 Immutable Event Log & Read-Only SQL/FTS5 Drill-Down** (`episodic_logs_fts`, `query_event_log` under `PRAGMA query_only = ON` + `EXPLAIN QUERY PLAN` table allowlist), **L0/L1 → L2 Provenance Lineage (indexed `source_event_ids` on both `memories` and `decisions`, rendered in `<ledger_context>`)**, **Closed-Loop Outcome-Calibrated Consolidation** (`outcome_failure_audit` staging, conservative verified-outcome confidence calibration, nocturnal failure sweep), lossless `UPDATE` LIFO rollback, full-payload chunked denylist scanning, and Cloudflare DO/Vectorize platform-limit hardening
- [x] **Phase 2 — `v0.2.0` Cognitive Dashboard Module:** Modular 4-tab Cognitive Dashboard (`src/modules/dashboard/`, served at `GET /dashboard`, `GET /mcp?ui=1`, and WAF-safe `POST /mcp?noc=<action>`) with system-aware **Swiss Light & Dark Mode**, collapsible Top-2 Connected Surfaces / Top-3 Storage Engine folds, **Tab 2** Tier-2 L2 Event-Log Drill-Down positioned above the L2/epistemic-filtered Memory Explorer (with frame-wrapped `ID:`/`URI:` cards & native `<dialog>` inline governance), **Tab 3** `localStorage`-persisted `memory_conflicts` filtering, **Tab 4** Direct Namespace Classification Override & Persistence (atomic SQLite/FTS5/Vectorize + LIFO rollback), and dynamic client discovery
- [x] **Phase 3 — `v0.3.0` OAuth 2.1 / OIDC Connector Module:** Opt-in OAuth 2.1 + PKCE (`S256`), fail-closed CORS/Origin allowlist, generic OIDC upstream connector (`RS256`/`ES256` JWKS + `/userinfo` fallback, Cloudflare Access compatible), RFC 9728/8414/7591/7009 discovery/DCR/revocation endpoints, multi-client redirect presets (`claude`, `chatgpt`, `gemini`, `loopback`), dual-key `OAUTH_HMAC_SECRET` rotation, optional `LEDGER_CACHE` KV `jti` revocation / replay protection / rate limiting, and strict PSK-only privilege separation for Dashboard NOC actions (`src/modules/oauth/`)
- [x] **Phase 4 — `v0.4.0` Hybrid Cloud-to-LAN Federation Module:** Opt-in Tier-2 archive federation (`src/modules/federation/`: D1 `ARCHIVE_DB` FTS5 + secondary `ARCHIVE_VECTOR_INDEX` 4-way RRF recall, PSK-only `/federation/status`, `/federation/sync`, and `/federation/archive/init` routes, zero overhead when unbound) and generic zero-dependency local Markdown / Qdrant sync daemon template (`templates/local-sync/`)
- **Planned Commercial Add-Ons:** **Backup / DR / BCDR** (`R2` off-site snapshots, point-in-time recovery bookmarks, cross-region recovery) for all client tiers, and **Enterprise Multi-Tenant SaaS** (`instanceId`-routed multi-DO workspace sharding on commercial request)

---

## License

Lemon Ledger is dual-licensed under either of the following, at your option:

* [Apache License, Version 2.0](./LICENSE-APACHE)
* [MIT License](./LICENSE-MIT)
