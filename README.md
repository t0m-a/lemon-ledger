# Lemon Ledger

**Model-agnostic persistent memory and context ledger for AI coding agents, built for Cloudflare Edge.**

*Website:* [lemonledger.dev](https://lemonledger.dev) | *License:* Dual-licensed under Apache-2.0 or MIT

> **Status: `v0.1` Core Cognitive Engine Complete (Wave 1 + Wave 2 Hardened; Wave 3 Onboarding & Evals Next)**
>
> The core single-tenant Cloudflare Workers + Durable Objects engine, full 12-tool Streamable HTTP MCP server, hybrid retrieval stack, active memory governance, nocturnal consolidation, pluggable LLM adapter, and opt-in Cloudflare Queues fallback are implemented and verified. Next up for `v0.1.0`: 1-command bootstrap (`npm run init`), synthetic golden eval runner, and multi-client connection guides.

---

## Architecture Overview

Lemon Ledger runs as a self-hosted **Model Context Protocol (MCP)** memory ledger inside a single-tenant **Cloudflare Durable Object** (`LemonLedgerDO`), combining SQLite FTS5, Cloudflare Vectorize, temporal Knowledge Graph traversal, and active governance with zero LLM vendor lock-in.

```mermaid
flowchart LR
    CLIENTS["MCP Clients<br/>Claude Code · Cursor · Windsurf<br/>Gemini CLI · Codex · OpenCode"]
    WORKER["Cloudflare Worker (src/index.ts)<br/>Fail-Closed Bearer Auth · POST /mcp<br/>GET /health · Optional Queue Consumer"]
    DO["LemonLedgerDO (src/ledger-do.ts)<br/>SQLite + FTS5 · Temporal KG · ADRs<br/>Triage · Outcomes · Rollback · Alarm"]
    VEC["Cloudflare Vectorize<br/>bge-m3 (1024-dim)"]
    AI["Pluggable LLM & Reranker<br/>Workers AI (default) · OpenAI-Compat · Anthropic"]
    QUEUE["Optional LEDGER_QUEUE<br/>(Auto Sync Fallback When Unbound)"]

    CLIENTS -->|"Streamable HTTP MCP"| WORKER
    WORKER -->|"DO RPC"| DO
    DO --> VEC
    DO --> AI
    DO -.->|"Opt-In Async Jobs"| QUEUE
    QUEUE -.->|"queue() Batch Consumer"| WORKER
```

### Module Layout (`src/`)

```text
src/
├── index.ts                  # Worker router: POST /mcp, GET /health, timing-safe Bearer auth, optional queue()
├── ledger-do.ts              # LemonLedgerDO facade implementing LedgerServiceContract + alarm()
├── config.ts                 # Declarative tenant config (namespaces, routing rules, protected patterns, ReDoS guard)
├── schema.ts                 # 12-table DO SQLite DDL + FTS5 sync triggers + weighted BM25 & 1-2 hop KG SQL
├── types.ts                  # Shared Env, DTOs, LlmProvider, and LedgerServiceContract interfaces
├── llm-provider.ts           # Pluggable LLM adapter (workers_ai default | openai_compatible | anthropic)
├── denylist.ts               # Opt-in CONTENT_DENYLIST_B64 guard (zero hardcoded rules, redacted client errors)
├── version.ts                # Semantic version & MCP server identity ("lemon-ledger-mcp")
├── mcp/
│   └── tools.ts              # All 12 MCP tools registered in strict alphabetical order with Zod v4 schemas
└── core/
    ├── storage.ts            # Memory CRUD, deterministic IDs, Vectorize sync + stale-vector eviction, soft/hard delete
    ├── retrieval.ts          # Safe FTS5 + weighted BM25 + Vectorize + RRF + bge-reranker-base + explain
    ├── graph.ts              # Temporal entities/edges, protected-entity guard, 1-2 hop expansion & search
    ├── context-compiler.ts   # Token-budgeted U-shaped & descending <ledger_context> XML compiler
    ├── governance.ts         # Immutable ADRs, contradiction triage, outcomes, validations, diffs & LIFO rollback
    ├── consolidation.ts      # Nocturnal DurableObject.alarm() sleep cycle, PageRank refresh, decay & policy quarantine
    └── jobs.ts               # Idempotent async_jobs runner (reindex_memories, text_replace_cross_layer) + sync fallback
```

---

## Core Capabilities (Implemented)

* **12-Tool Model-Agnostic MCP Surface (Strict Alphabetical Registration for KV-Cache Alignment):**
  1. `bulk_remember` — Sequential batch ingestion (bounded to 100 items/call) with vector indexing and graph triples
  2. `forget_memory` — Reversible `soft_retire` or permanent `hard_delete` with protected-entity edge guards and audit trail
  3. `get_ledger_health` — Table counts, namespace breakdown, observed clients, LLM provider, queue status, and consolidation state
  4. `get_overnight_diff` — Morning session hydration with before/after mutation diffs, consolidation runs, active ADRs, and pending conflict count
  5. `hybrid_recall` — Weighted BM25 (FTS5) + Vectorize `bge-m3` + 1 to 2-hop KG + RRF + `bge-reranker-base` + U-shaped `<ledger_context>` XML compiler with optional `explain` breakdown
  6. `log_decision` — Immutable Architectural Decision Records (ADRs) with atomic `supersedes` chaining
  7. `log_episodic_event` — Session milestone buffer feeding the nocturnal consolidation alarm
  8. `record_outcome` — Structured task outcome and failed-attempt ledger linked to cited memories
  9. `remember_fact` — Semantic/procedural memory upsert with declarative namespace routing, Vectorize sync, and KG triples
  10. `resolve_conflict` — Semantic contradiction triage (`keep`, `supersede`, `merge`, `dismiss`)
  11. `search_graph` — 1 to 2-hop Knowledge Graph neighborhood lookup with optional relation and namespace filters
  12. `validate_memory` — Evidence-backed confirmation, monotone weakening, or invalidation (with optional auto-retire)
* **Security & Operational Hardening:**
  * **Fail-Closed Authentication & Security Headers:** `POST /mcp` requires a configured `MCP_BEARER_TOKEN` verified via constant-time SHA-256 comparison (returns `503` if unset/blank, `401` on invalid/missing token, `405` on non-`POST`, `413` above `2 MiB`). All HTTP responses include `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'`, and `Referrer-Policy: no-referrer`.
  * **Minimal Public Health Endpoint:** Unauthenticated `GET /health` returns `{ ok, status, version }` with zero DO queries or internal data exposure; Bearer-authenticated `GET /health` returns the full `LedgerHealthResult`.
  * **Active Governance Integrity:** Strict LIFO `rollbackMutation` for `INSERT`, `UPDATE`, `CONSOLIDATE` (automatically re-pending source episodic logs), and reversible `soft_retire` deletions; irreversible `hard_delete` prevents partial row fabrication.
  * **Resilient Async & Nocturnal Pipelines:** At-least-once idempotent `LEDGER_QUEUE` job claiming with automatic synchronous fallback when unbound, static ReDoS protection (including overlapping-quantifier detection), cached 64 KB-bounded denylist scanning, `https://` enforcement on `LLM_API_BASE` (with explicit `ALLOW_INSECURE_LLM_BASE=true` opt-out for local HTTP endpoints) + 30s `AbortSignal.timeout`, and content-policy quarantine during consolidation to prevent head-of-line stalling.

---

## Configuration & Local Verification

1. Copy [wrangler.example.jsonc](./wrangler.example.jsonc) to `wrangler.jsonc` and optionally [ledger.config.example.json](./ledger.config.example.json) to `ledger.config.json` (both are gitignored).
2. Create your Vectorize index (`1024` dimensions, `cosine` metric for `@cf/baai/bge-m3`) and provision encrypted Cloudflare secrets (**never** put tokens or API keys in `wrangler.jsonc` `vars`):
   ```bash
   npx wrangler vectorize create lemon-ledger-bge-m3 --dimensions=1024 --metric=cosine
   npx wrangler secret put MCP_BEARER_TOKEN
   ```
3. Optional server-side LLM override (Cloudflare Workers AI is used out of the box with zero external keys):
   * Set `LLM_PROVIDER` (`openai_compatible` or `anthropic`), `LLM_MODEL`, and an `https://` `LLM_API_BASE` in `vars` (set `ALLOW_INSECURE_LLM_BASE=true` only when targeting a local `http://` server).
   * Store `LLM_API_KEY` as an encrypted secret:
     ```bash
     npx wrangler secret put LLM_API_KEY
     ```
4. Install dependencies, typecheck, and deploy:
   ```bash
   npm install
   npm run typecheck
   npm run deploy
   ```

---

## 4-Milestone Rollout

- [x] **Bootstrap:** Brand (`Lemon Ledger`), domain (`lemonledger.dev`), dual `Apache-2.0 / MIT` license, and clean-room repository initialization
- [x] **`v0.1` Core Engine (Waves 0–2):** `LemonLedgerDO`, 12-table DO SQLite + FTS5 + Vectorize `bge-m3` + 1–2 hop KG + RRF + Cross-Encoder Reranker + `<ledger_context>`, all 12 MCP tools, contradiction triage, outcomes/validations, mutation diffs & LIFO rollback, nocturnal consolidation, pluggable LLM adapter, opt-in Queues with sync fallback, and 4-pass security/integrity hardening
- [ ] **`v0.1.0` Launch Readiness (Wave 3):** 1-command bootstrap (`scripts/init.mjs`), synthetic 10-query Node ESM golden eval suite (`eval/run_eval.mjs`), multi-LLM client connection guides, and live multi-client verification
- [ ] **`v0.2` Cognitive Dashboard Module:** Modular 4-tab Cognitive Dashboard (`src/modules/dashboard/`) with dynamic client discovery and interactive triage, validation, and rollback views
- [ ] **`v0.3` OAuth 2.1 / OIDC Connector Module:** Opt-in OAuth 2.1 + PKCE, CORS/Origin allowlist, and generic OIDC authentication module (`src/modules/oauth/`) with multi-client redirect presets
- [ ] **`v0.4` Hybrid Cloud-to-LAN Federation Module:** Opt-in Tier-2 archive federation (`src/modules/federation/`) and generic local Markdown / vector sync template

---

## License

Lemon Ledger is dual-licensed under either of the following, at your option:

* [Apache License, Version 2.0](./LICENSE-APACHE)
* [MIT License](./LICENSE-MIT)
