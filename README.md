<div align="center">

# 🍋 Lemon Ledger (`lemonledger.dev`)

### **Model-Agnostic Persistent Memory, Temporal Knowledge Graph & Active Context Ledger for AI Coding Agents**

[![Release v0.4.0](https://img.shields.io/badge/Release-v0.4.0_Shipped_%26_Live-F5C518?style=for-the-badge&logo=github&logoColor=111827)](https://github.com/t0m-a/lemon-ledger/releases)
[![MCP Streamable HTTP](https://img.shields.io/badge/MCP-Streamable_HTTP_%2813_Tools%29-0051C3?style=for-the-badge&logo=cloudflare&logoColor=white)](https://modelcontextprotocol.io)
[![Cognitive Dashboard](https://img.shields.io/badge/Dashboard-4--Tab_Swiss_Light_%2F_Dark-06B6D4?style=for-the-badge&logo=cloudflareworkers&logoColor=white)](https://lemonledger.dev/dashboard)
[![OAuth 2.1 & OIDC](https://img.shields.io/badge/Auth-PSK_%2B_Opt--In_OAuth_2.1_%2F_OIDC-10B981?style=for-the-badge&logo=openid&logoColor=white)](#opt-in-modules-v02--v04)
[![Hybrid Federation](https://img.shields.io/badge/Federation-Opt--In_D1_%2B_LAN_Sync-8B5CF6?style=for-the-badge&logo=sqlite&logoColor=white)](#opt-in-modules-v02--v04)

[![Cloudflare Workers & DO](https://img.shields.io/badge/Cloudflare-Workers_%2B_DO_SQLite_FTS5-F38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/durable-objects/)
[![Vectorize & Reranker](https://img.shields.io/badge/Vectorize-bge--m3_%281024d%29_%2B_bge--reranker-F59E0B?style=for-the-badge&logo=cloudflare&logoColor=white)](https://developers.cloudflare.com/vectorize/)
[![Pluggable LLM](https://img.shields.io/badge/Inference-Workers_AI_%7C_OpenAI_%7C_Anthropic-EC4899?style=for-the-badge&logo=anthropic&logoColor=white)](./src/llm-provider.ts)
[![TypeScript 5.8](https://img.shields.io/badge/TypeScript-5.8_Strict_%2B_Zod_v4-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](./tsconfig.json)
[![Dual License](https://img.shields.io/badge/License-Apache--2.0_%2F_MIT-2EA44F?style=for-the-badge)](./LICENSE-APACHE)

**First complete open-core release (`v0.4.0` — Phases 0 through 4 shipped & live on [`lemonledger.dev`](https://lemonledger.dev/health)).**  
A stateful, single-tenant **CQRS Event-Sourced Memory Hierarchy (`L0` / `L1` / `L2`)** running inside one **Cloudflare Durable Object** (`LemonLedgerDO`) that gives **Claude Code, Cursor, Windsurf, Gemini CLI, Codex, OpenCode**, and web/browser MCP clients one shared, auditable cognitive backbone — with **zero vendor lock-in**, a **4-Tab Swiss Light/Dark Cognitive Dashboard**, **opt-in OAuth 2.1 / OIDC**, and **opt-in Hybrid Cloud-to-LAN Federation**.

[Live Edge Endpoint (`lemonledger.dev`)](https://lemonledger.dev/health) •
[Architecture](#-architecture--cqrs-l0--l1--l2-hierarchy) •
[13 MCP Tools](#-13-tool-mcp-surface) •
[Opt-In Modules](#-opt-in-modules-v02--v04) •
[5-Minute Deploy](#-5-minute-self-hosted-deployment) •
[Connect Clients](#-connecting-mcp-clients) •
[Milestone Status](#-4-milestone-rollout-shipped--published)

</div>

---

## 📑 Table of Contents

- [Why Lemon Ledger?](#-why-lemon-ledger)
- [Architecture & CQRS `L0` / `L1` / `L2` Hierarchy](#-architecture--cqrs-l0--l1--l2-hierarchy)
  - [The Four Memory Vaults](#the-four-memory-vaults)
  - [Hybrid Retrieval & U-Shaped `<ledger_context>` Pipeline](#hybrid-retrieval--u-shaped-ledger_context-pipeline)
- [13-Tool MCP Surface](#-13-tool-mcp-surface)
- [Opt-In Modules (`v0.2` – `v0.4`)](#-opt-in-modules-v02--v04)
  - [1. 4-Tab Cognitive Dashboard (`src/modules/dashboard/`)](#1-4-tab-cognitive-dashboard-srcmodulesdashboard)
  - [2. OAuth 2.1 / PKCE & OIDC Connector (`src/modules/oauth/`)](#2-oauth-21--pkce--oidc-connector-srcmodulesoauth)
  - [3. Hybrid Cloud-to-LAN Federation & Local Sync (`src/modules/federation/` & `templates/local-sync/`)](#3-hybrid-cloud-to-lan-federation--local-sync-srcmodulesfederation--templateslocal-sync)
- [Security & Operational Hardening](#-security--operational-hardening)
- [5-Minute Self-Hosted Deployment](#-5-minute-self-hosted-deployment)
- [Connecting MCP Clients](#-connecting-mcp-clients)
- [Repository & Module Layout](#-repository--module-layout)
- [4-Milestone Rollout (Shipped & Published)](#-4-milestone-rollout-shipped--published)
- [License](#-license)

---

## 💡 Why Lemon Ledger?

Most AI memory tools are passive vector dumps that silently accumulate stale facts, contradict architectural decisions, and lock you into a single IDE or LLM provider.

**Lemon Ledger** treats agent memory as an **auditable, event-sourced state ledger** running inside one **Cloudflare Durable Object** (`LemonLedgerDO`):

* **Zero Vendor Lock-In (Client + Server):** Standard Streamable HTTP MCP on the client side (`Claude Code`, `Cursor`, `Windsurf`, `Gemini CLI`, `Codex`, `OpenCode`, or browser clients via OAuth 2.1), paired with a pluggable server-side LLM adapter (**Cloudflare Workers AI** out of the box with zero external API keys, or switchable to **OpenAI-compatible** and **Anthropic** endpoints).
* **Active Memory Governance:** Immutable ADRs with superseding chains, semantic contradiction detection & triage (`list | audit | keep | supersede | merge | dismiss`), task outcome & failed-attempt tracking, evidence-backed confidence validation, before/after mutation diffs with **strict lossless LIFO rollback**, and automated nocturnal consolidation (`DurableObject.alarm()`).
* **5-Minute Minimal Footprint:** Base deployment requires only **Cloudflare Workers, Durable Objects (SQLite), Vectorize, and Workers AI**. Queues (`LEDGER_QUEUE`), KV (`LEDGER_CACHE`), OAuth 2.1/OIDC, and Tier-2 Archive Federation (`ARCHIVE_DB` / `ARCHIVE_VECTOR_INDEX`) are strictly **opt-in** with automatic fallbacks and zero overhead when unbound.

---

## 🏗️ Architecture & CQRS `L0` / `L1` / `L2` Hierarchy

```mermaid
flowchart TB
    CLIENTS["🖥️ MCP Clients (Zero Lock-In)<br/>Claude Code · Cursor · Windsurf · Gemini CLI · Codex · OpenCode · Web Clients (OAuth 2.1)"]
    UI["🎛️ 4-Tab Cognitive Dashboard<br/>GET /dashboard · GET /mcp?ui=1 · WAF-Safe POST /mcp?noc=action"]
    LAN["💻 Local LAN Sync Daemon (templates/local-sync/)<br/>Markdown Vaults · Git Docs · Local Qdrant over HTTPS / Zero-Trust"]

    subgraph EDGE["☁️ Cloudflare Worker Gateway (src/index.ts)"]
        AUTH["Fail-Closed Auth & Security Headers<br/>Constant-Time PSK Bearer · Opt-In OAuth 2.1/OIDC + KV · CORS Allowlist"]
        MCP["Streamable HTTP MCP Server<br/>13 Alphabetical Tools (Zod v4)"]
        FED_RT["Opt-In Federation Routes<br/>GET /federation/status · POST /federation/sync · /archive/init"]
    end

    subgraph DO["🍋 LemonLedgerDO (Single-Tenant Durable Object SQLite)"]
        L0["L0 · Hot Context Cache & Normative Layer<br/>Relevance-Ranked Active ADRs · Overnight Diffs · Contradiction Triage"]
        L1["L1 · Hybrid Semantic & Relational Projection Index<br/>SQLite FTS5 BM25 · 1–2 Hop PageRank KG · Synaptic RRF · U-Shaped Compiler"]
        L2["L2 · Tier-2 Immutable Event Store (Lossless Truth)<br/>episodic_logs + episodic_logs_fts · memory_mutations · PRAGMA query_only Drill-Down"]
        SLEEP["Nocturnal alarm() Consolidation<br/>Single-Flight Claim · Failure-Audit Sweep · PageRank · Decay"]
    end

    VEC["🔍 Cloudflare Vectorize<br/>bge-m3 (1024-dim Cosine)"]
    AI["🧠 Pluggable LLM & Reranker<br/>Workers AI (default) · OpenAI-Compat · Anthropic<br/>+ bge-reranker-base Stage-2 Cross-Encoder"]
    ARCHIVE["📚 Opt-In Tier-2 Archive Federation<br/>Cloudflare D1 (ARCHIVE_DB FTS5) + Secondary Vectorize (ARCHIVE_VECTOR_INDEX)"]
    QUEUE["⚙️ Opt-In LEDGER_QUEUE<br/>(Automatic Sync Fallback When Unbound)"]

    CLIENTS -->|"Streamable HTTP MCP<br/>Bearer / OAuth + X-Ledger-Client-Id"| AUTH
    UI -->|"PSK-Only NOC Multiplexer"| AUTH
    LAN -->|"PSK-Only Batch Sync"| FED_RT

    AUTH --> MCP
    MCP -->|"DO RPC"| L1
    FED_RT -->|"DO + D1 Upsert"| L1
    FED_RT -.-> ARCHIVE

    L1 <--> L0
    L1 <--> L2
    L1 --> VEC
    L1 --> AI
    L1 -.->|"Opt-In 4-Way RRF"| ARCHIVE
    SLEEP -.-> L0
    SLEEP -.-> L1
    SLEEP -.-> L2
    L1 -.->|"Opt-In Async Jobs"| QUEUE
```

### The Four Memory Vaults

| Tier | Vault | What It Stores | How Lemon Ledger Uses It |
| :-: | :--- | :--- | :--- |
| **L0** | **Architectural Rulebook**<br/>*(`decisions`)* | Immutable Architectural Decision Records (`title`, `decision`, `rationale`, `supersedes`, `source_event_ids`). | Relevance-ranked per query and pinned at the top of `<ledger_context>` (`<= 25%` budget) so agents never silently violate locked decisions. |
| **L1** | **Semantic & Procedural Index**<br/>*(`memories` + `memories_fts` + Vectorize)* | Durable facts, runbooks, procedures, and nightly digests backed by `outcomes` and `memory_validations`. | Searched across weighted FTS5 BM25 + 1024-dim `bge-m3` cosine similarity (+ opt-in Tier-2 D1/Vectorize), fused via RRF with synaptic `accessBoost` & spaced-repetition half-life, then reranked with `bge-reranker-base`. |
| **L1** | **Temporal Knowledge Graph**<br/>*(`entities` + `edges`)* | Directed `(Subject) --[RELATION]--> (Object)` triples with `valid_from` / `valid_until` and protected-entity guards. | Expands 1-hop and 2-hop active subgraphs (`valid_until IS NULL`) weighted by damped PageRank salience. |
| **L2** | **Tier-2 Immutable Event Store**<br/>*(`episodic_logs` + `episodic_logs_fts` + `memory_mutations`)* | Append-only session milestones, observations, and lossless before/after mutation diffs. | Queried on demand via read-only `query_event_log` (`PRAGMA query_only = ON` + `EXPLAIN QUERY PLAN` allowlist), linked to L0/L1 via indexed `source_event_ids`, and rolled back via strict LIFO `rollbackMutation`. |

### Hybrid Retrieval & U-Shaped `<ledger_context>` Pipeline

```mermaid
flowchart LR
    Q["🔍 Query + Token Budget"] --> C1["1️⃣ Lexical + Semantic<br/>FTS5 BM25 + Vectorize bge-m3<br/>(+ Opt-In D1/Vec Archive)"]
    C1 --> C2["2️⃣ Weighted RRF & Modifiers<br/>Synaptic accessBoost + Spaced-Repetition<br/>Half-Life + Confidence & Importance"]
    C2 --> C3["3️⃣ Stage-2 Cross-Encoder<br/>@cf/baai/bge-reranker-base<br/>+ 1–2 Hop PageRank KG"]
    C3 --> C4["4️⃣ U-Shaped Attention Packing<br/>ADRs (<=25%) · #1 Top · #2 Bottom · #3+ Middle<br/>+ L0/L1->L2 source_events Provenance"]
    C4 --> OUT["📦 <ledger_context> XML<br/>Guaranteed <= tokenBudget"]
```

---

## 🛠️ 13-Tool MCP Surface

All 13 tools are registered in **strict alphabetical order** for deterministic JSON Schema serialization and downstream LLM KV-cache prefix alignment:

| # | Tool | Purpose |
| :-: | :--- | :--- |
| 1 | `bulk_remember` | Sequential batch ingest (up to 100 items/call) with vector indexing, L2 provenance IDs, and KG triples |
| 2 | `forget_memory` | Reversible `soft_retire` or permanent `hard_delete` with protected-entity edge guards and audit log |
| 3 | `get_ledger_health` | Table counts, namespace stats, observed clients, active LLM provider, queue/OAuth/KV/federation status, and alarm |
| 4 | `get_overnight_diff` | Morning session hydration: before/after mutation diffs, consolidation digests, active ADRs, and pending conflicts |
| 5 | `hybrid_recall` | Token-budgeted hybrid FTS5 + Vectorize + KG (+ opt-in Tier-2 Archive) + RRF + reranked `<ledger_context>` with `explain` |
| 6 | `log_decision` | Immutable Architectural Decision Records (ADRs) with atomic `supersedes` chaining and L2 `sourceEventIds` |
| 7 | `log_episodic_event` | Session milestone buffer feeding `episodic_logs_fts` and the nocturnal `alarm()` sleep cycle |
| 8 | `query_event_log` | Read-only L2 Tier-2 Event Store drill-down (`describe`, FTS5 `search`, `window` ±radius, guarded `sql`) |
| 9 | `record_outcome` | Structured task outcome & failed-attempt ledger with conservative confidence calibration and `outcome_failure_audit` staging |
| 10 | `remember_fact` | Semantic/procedural fact upsert with declarative namespace routing, L2 `sourceEventIds`, Vectorize sync, and KG triples |
| 11 | `resolve_conflict` | List, audit, or triage semantic contradictions & failure audits (`list`, `audit`, `keep`, `supersede`, `merge`, `dismiss`) |
| 12 | `search_graph` | 1 to 2-hop Knowledge Graph neighborhood lookup with relation and namespace filters |
| 13 | `validate_memory` | Evidence-backed confirmation, monotone weakening, or invalidation (with optional auto-retire) |

---

## 🧩 Opt-In Modules (`v0.2` – `v0.4`)

### 1. 4-Tab Cognitive Dashboard (`src/modules/dashboard/`)
Served directly from the Worker at `GET /dashboard` or `GET /mcp?ui=1` (with WAF-safe `POST /mcp?noc=<action>` multiplexer and strict PSK-only authentication):
- **System-Aware Swiss Light & Dark Mode:** `<meta name="color-scheme" content="light dark">`, FOUC-prevention script, `light-dark()` CSS tokens with `@supports` fallback, live CSS-variable-driven Knowledge Graph `<canvas>`, and cross-tab `localStorage` sync.
- **Tab 1 — Overview & Health:** Live KPIs, collapsible **Top-2 Connected Client Surfaces** (dynamic discovery via `X-Ledger-Client-Id`), collapsible **Top-3 Storage Engines & Indexes** (automatically reflecting Queues, OAuth/KV, and Federation status), interactive KG canvas, and live `hybrid_recall` playground.
- **Tab 2 — L2 Event-Log Drill-Down & Memory Explorer:** Read-only L2 `query_event_log` panel positioned above the server-paginated Memory Explorer (filterable by `sourceEventId`, `with_l2`/`without_l2`, epistemic status, namespace, and sort order) with native `<dialog>` inspection modal and inline governance.
- **Tab 3 — Sleep Cycle, Contradiction Triage & Outcomes:** `localStorage`-persisted `memory_conflicts` filtering (`All` / `Pending Only` / `Resolved Only`), manual consolidation/audit/purge triggers, and outcome recording.
- **Tab 4 — Direct Namespace Reassignment, Mutation Diffs & Jobs:** Dry-run & atomic namespace override across SQLite (`memories`, `decisions`, KG `edges`, `memory_conflicts`), FTS5, and Vectorize partitions, before/after mutation diff stream with strict LIFO rollback, and async maintenance jobs.

### 2. OAuth 2.1 / PKCE & OIDC Connector (`src/modules/oauth/`)
Disabled by default (zero extra routes when unset). Enable with `OAUTH_ENABLED="true"` to connect browser-based AI clients (`Claude`, `ChatGPT`, `Gemini`) or local RFC 8252 loopback CLIs:
- **Standards-Compliant:** Mandatory PKCE (`S256`), RFC 9728 / RFC 8414 / OIDC discovery metadata, RFC 7591 dynamic client registration, RFC 7009 token revocation, and refresh token rotation.
- **Generic Upstream OIDC:** `RS256` / `ES256` JWKS verification with automatic key-rotation refetch + `/userinfo` fallback (compatible with Cloudflare Access and standard OIDC IdPs).
- **Strict Privilege Separation:** Dual-key HMAC-SHA256 signing (`OAUTH_HMAC_SECRET` isolated from `MCP_BEARER_TOKEN`), optional `LEDGER_CACHE` KV `jti` revocation / replay protection / rate limiting, and **PSK-only enforcement** on Dashboard NOC and `/federation/*` routes.

### 3. Hybrid Cloud-to-LAN Federation & Local Sync (`src/modules/federation/` & `templates/local-sync/`)
Strictly opt-in with **zero overhead, zero extra routes, and zero DO stub work** when unbound:
- **Tier-2 Archive 4-Way RRF:** Bind optional `ARCHIVE_DB` (Cloudflare D1 FTS5) and/or `ARCHIVE_VECTOR_INDEX` (secondary Vectorize index) to fuse archive documents (`archive:<docId>`, `tier="archive"` in XML) directly into `hybrid_recall` and Stage-2 cross-encoder reranking with `json_each(?)` D1 hydration, per-namespace Vectorize partitioning, and primary embedding reuse.
- **PSK-Only Federation Endpoints:** `GET /federation/status`, `POST /federation/sync` (`ledger` / `archive` / `both` targets, ≤64-byte deterministic Vectorize IDs, `rel_path` conflict resolution, incremental `removedIds` pruning, and full nested `CONTENT_DENYLIST_B64` enforcement), and `POST /federation/archive/init`.
- **Zero-Dependency Local Sync Daemon ([`templates/local-sync/`](./templates/local-sync/README.md)):** Self-hostable Node.js 20+ ESM template (`sync-daemon.mjs`) with heading-aware Markdown chunking, Qdrant REST scroll pagination, incremental SHA-256 manifest diffing (partial-failure safe), HTTPS/Zero-Trust M2M enforcement, and `/mcp` `bulk_remember` fallback.

---

## 🛡️ Security & Operational Hardening

* **Fail-Closed Auth & Privilege Boundaries:** `POST /mcp` enforces constant-time SHA-256 `MCP_BEARER_TOKEN` verification (`503` if unset/blank, `401` on invalid/missing token, `405` on wrong method, `413` above `2 MiB` including streaming bodies without `Content-Length`). Dashboard NOC (`?noc=`) and `/federation/*` strictly reject OAuth `lat.*` tokens.
* **HTTP Security Headers:** Every API/error response includes `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'` (scoped CSP on `/dashboard`), and `Referrer-Policy: no-referrer`.
* **Minimal Public Liveness:** Unauthenticated `GET /health` returns only `{ ok, status, version }` with zero DO queries or internal data exposure; Bearer-authenticated `GET /health` returns full `LedgerHealthResult`.
* **Safe Regex, L2 SQL & Content Policy Guard:** Static ReDoS validator, cached `CONTENT_DENYLIST_B64` with overlapping 64 KB chunked scanning across nested metadata/triples/joined fields and redacted client errors, guarded `query_event_log` SQL (`PRAGMA query_only = ON`, `EXPLAIN QUERY PLAN` L2 allowlist, `<= 1` JOIN, 128 KB UTF-8 byte cap), and `https://` enforcement on external endpoints.
* **Cloudflare Platform-Limit Resilience:** Strict lossless LIFO rollback, single-flight consolidation claiming, Vectorize `topK <= 50` & ≤64-byte archive vector IDs, DO/D1 `json_each(?)` hydration well below the 100-parameter limit, idempotent `LEDGER_QUEUE` job claiming with sync fallback, and stale-vector eviction.

---

## 🚀 5-Minute Self-Hosted Deployment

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

> **Encrypted Secrets Only:** Never hardcode `MCP_BEARER_TOKEN`, `OAUTH_HMAC_SECRET`, `OAUTH_CLIENT_SECRET`, or `LLM_API_KEY` in `wrangler.jsonc` `vars`. Always provision them via `npx wrangler secret put`. To switch server-side consolidation from default Workers AI to OpenAI-compatible or Anthropic, set `LLM_PROVIDER`, `LLM_MODEL`, and an `https://` `LLM_API_BASE` in `vars` (set `ALLOW_INSECURE_LLM_BASE="true"` only for local `http://` development endpoints) and run `npx wrangler secret put LLM_API_KEY`.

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

## 🔌 Connecting MCP Clients

Point any Streamable HTTP MCP client at `https://<your-domain>/mcp` with `Authorization: Bearer <MCP_BEARER_TOKEN>` and an optional `X-Ledger-Client-Id` header for per-agent audit attribution:

**Claude Code:**
```bash
claude mcp add --transport http lemon-ledger https://your-domain.example/mcp \
  --header "Authorization: Bearer YOUR_MCP_BEARER_TOKEN" \
  --header "X-Ledger-Client-Id: claude-code"
```

**Cursor / Windsurf / Antigravity / OpenCode / Generic MCP JSON:**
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

## 📂 Repository & Module Layout

```text
lemon-ledger/
├── src/
│   ├── index.ts                  # Worker router: POST /mcp, GET /health, Dashboard, OAuth, Federation, queue()
│   ├── ledger-do.ts              # LemonLedgerDO facade implementing LedgerServiceContract + alarm()
│   ├── config.ts                 # Declarative tenant config, namespace routing, protected entity & ReDoS guards
│   ├── schema.ts                 # 12-table DO SQLite DDL + FTS5 triggers + weighted BM25 & 1–2 hop KG SQL
│   ├── types.ts                  # Shared Env, DTOs, LlmProvider, and LedgerServiceContract interfaces
│   ├── llm-provider.ts           # Pluggable LLM adapter (workers_ai default | openai_compatible | anthropic)
│   ├── denylist.ts               # Cached opt-in CONTENT_DENYLIST_B64 guard (overlapping 64 KB scan, redacted errors)
│   ├── version.ts                # Semantic version ("0.4.0") & MCP server identity ("lemon-ledger-mcp")
│   ├── mcp/
│   │   └── tools.ts              # All 13 MCP tools registered alphabetically with strict Zod v4 schemas
│   ├── core/
│   │   ├── dashboard-ops.ts      # Dashboard snapshot, L2-filtered paginated explorer, atomic namespace reassignment
│   │   ├── event-log.ts          # L2 Tier-2 Event Store drill-down (describe/search/window/guarded sql) & provenance
│   │   ├── storage.ts            # Memory CRUD, idempotent migrations, Vectorize sync + stale-vector eviction
│   │   ├── retrieval.ts          # Safe FTS5 + weighted BM25 + Vectorize + opt-in Archive 4-way RRF + reranker
│   │   ├── graph.ts              # Temporal entities/edges, protected-entity guard, 1–2 hop expansion & search
│   │   ├── context-compiler.ts   # Token-budgeted U-shaped & descending <ledger_context> XML compiler
│   │   ├── governance.ts         # Immutable ADRs, contradiction triage, outcome calibration, diffs & LIFO rollback
│   │   ├── consolidation.ts      # Single-flight nocturnal alarm() sleep cycle, failure-audit sweep, PageRank & decay
│   │   └── jobs.ts               # Idempotent async_jobs runner (reindex_memories, text_replace_cross_layer)
│   └── modules/
│       ├── dashboard/            # [v0.2] 4-Tab Swiss Light/Dark Cognitive Dashboard (routes, template, styles, client)
│       ├── oauth/                # [v0.3] Opt-in OAuth 2.1 + PKCE / OIDC connector, CORS allowlist & KV revocation
│       └── federation/           # [v0.4] Opt-in Tier-2 D1/Vectorize Archive RRF & Cloud-to-LAN sync routes
├── templates/
│   └── local-sync/               # [v0.4] Zero-dependency local Markdown & Qdrant sync daemon + D1 archive SQL
├── wrangler.example.jsonc        # Clean-room Cloudflare Workers configuration template
└── ledger.config.example.json    # Declarative namespaces, routing rules & consolidation config template
```

---

## 🏁 4-Milestone Rollout (Shipped & Published)

All four open-core milestones (`v0.1.0` → `v0.4.0`) are **complete, audited, and live on [`https://lemonledger.dev`](https://lemonledger.dev/health)**:

| Milestone | Version | Status | Highlights |
| :--- | :-: | :-: | :--- |
| **Phase 0 — Bootstrap** | `v0.0` | ✅ Shipped | Brand (`Lemon Ledger`), domain (`lemonledger.dev`), dual `Apache-2.0 / MIT` license, clean-room repo |
| **Phase 1 — Core Cognitive Engine** | `v0.1.0` | ✅ Shipped | `LemonLedgerDO`, 12-table DO SQLite + FTS5 + Vectorize `bge-m3` + 1–2 hop KG + RRF + Reranker + `<ledger_context>`, pluggable LLM adapter, opt-in Queues + sync fallback |
| **Phase 1.1 — L2 Event Store & Provenance** | `v0.1.x` | ✅ Shipped | Read-only L2 `query_event_log` (`PRAGMA query_only = ON` + `EXPLAIN QUERY PLAN` allowlist), indexed `source_event_ids` on memories & decisions, closed-loop outcome-calibrated consolidation & lossless LIFO rollback |
| **Phase 2 — Cognitive Dashboard** | `v0.2.0` | ✅ Shipped | Modular 4-tab UI (`src/modules/dashboard/`) with Swiss Light/Dark Mode, Top-2/Top-3 folds, L2 drill-down above Explorer, persistent conflict triage, atomic Tab 4 namespace reassignment & `<dialog>` modal |
| **Phase 3 — OAuth 2.1 / OIDC Connector** | `v0.3.0` | ✅ Shipped | Opt-in OAuth 2.1 + PKCE (`S256`), RFC 9728/8414/7591/7009, generic OIDC (`RS256`/`ES256` JWKS + `/userinfo`), multi-client presets, dual-key rotation, optional KV revocation/rate-limiting & PSK-only admin boundary |
| **Phase 4 — Hybrid Cloud-to-LAN Federation** | `v0.4.0` | ✅ Shipped | Opt-in Tier-2 D1 + secondary Vectorize 4-way RRF (`src/modules/federation/`), PSK-only `/federation/*` sync/status/init routes, and zero-dependency local Markdown/Qdrant sync daemon (`templates/local-sync/`) |

> **Planned Commercial Add-Ons:** **Backup / Disaster Recovery (DR) & BCDR** (`R2` off-site snapshots and cross-region recovery) for all client tiers, and **Enterprise Multi-Tenant SaaS** (`instanceId`-routed multi-DO workspace sharding on commercial request).

---

## 📄 License

Lemon Ledger is dual-licensed under either of the following, at your option:

* [Apache License, Version 2.0](./LICENSE-APACHE)
* [MIT License](./LICENSE-MIT)
