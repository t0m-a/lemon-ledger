/**
 * Self-contained HTML shell for the Lemon Ledger v0.2 4-Tab Cognitive Dashboard.
 * Includes system-aware Swiss Light & Dark Mode with FOUC prevention,
 * Top-2/Top-3 collapsible folds, Tab 2 L2 drill-down above Memory Explorer,
 * Tab 3 persistent conflict filtering, Tab 4 direct namespace reassignment,
 * and native <dialog> inline memory governance.
 */

import { DASHBOARD_CLIENT_SCRIPT } from "./client-script";
import { DASHBOARD_STYLES } from "./styles";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#151b23"/><ellipse cx="32" cy="34" rx="20" ry="15" fill="#f5c518"/><path d="M12 34c-3 0-4-2-4-2s2-2 5-2M52 34c3 0 4-2 4-2s-2-2-5-2" stroke="#f5c518" stroke-width="3" stroke-linecap="round"/><path d="M32 19c4-6 10-7 12-5-2 4-6 7-12 5z" fill="#3fb950"/></svg>`;

/**
 * Minimal zero-leak sign-in gate served to unauthenticated requests on GET /,
 * GET /dashboard, and GET /mcp?ui=1. Contains zero dashboard DOM, zero instance
 * metadata, and zero browser-storage token persistence.
 */
export function renderLoginGateHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <script>try{var s=localStorage.getItem("color-scheme");if(s==="light"||s==="dark"){document.querySelector('meta[name="color-scheme"]').content=s;}}catch(e){}</script>
  <title>Sign in</title>
  <link rel="icon" href="/favicon.ico" type="image/svg+xml" />
  <style>
    :root {
      color-scheme: light dark;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 16px;
      background: light-dark(#f4f4f5, #09090b);
      color: light-dark(#09090b, #fafafa);
    }
    main {
      width: 100%;
      max-width: 360px;
      background: light-dark(#ffffff, #111113);
      border: 1px solid light-dark(rgba(9, 9, 11, 0.16), rgba(250, 250, 250, 0.14));
      border-radius: 10px;
      padding: 20px;
    }
    h1 { margin: 0 0 12px; font-size: 16px; font-weight: 600; }
    label { display: block; font-size: 12px; margin-bottom: 6px; color: light-dark(#52525b, #a1a1aa); }
    input {
      width: 100%;
      font: inherit;
      font-size: 14px;
      padding: 9px 11px;
      border-radius: 6px;
      border: 1px solid light-dark(rgba(9, 9, 11, 0.18), rgba(250, 250, 250, 0.18));
      background: light-dark(#f8fafc, #18181b);
      color: inherit;
      margin-bottom: 12px;
    }
    button {
      width: 100%;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      padding: 9px 12px;
      border-radius: 6px;
      border: 1px solid light-dark(#09090b, #fafafa);
      background: light-dark(#09090b, #fafafa);
      color: light-dark(#fafafa, #09090b);
      cursor: pointer;
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .err { color: #ef4444; font-size: 12px; margin-top: 8px; min-height: 16px; }
  </style>
</head>
<body>
  <main>
    <h1>Sign in</h1>
    <form id="auth-form">
      <label for="token-input">Key</label>
      <input id="token-input" type="password" autocomplete="current-password" placeholder="Enter key..." required autofocus />
      <button id="auth-submit-btn" type="submit">Continue</button>
    </form>
    <div id="auth-error" class="err" role="alert"></div>
  </main>
  <script>
    (function () {
      var form = document.getElementById("auth-form");
      var input = document.getElementById("token-input");
      var btn = document.getElementById("auth-submit-btn");
      var err = document.getElementById("auth-error");
      form.addEventListener("submit", async function (ev) {
        ev.preventDefault();
        var val = input.value.trim();
        if (!val) return;
        btn.disabled = true;
        btn.textContent = "Signing in...";
        err.textContent = "";
        try {
          var res = await fetch("/mcp?noc=auth_login", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({ key: val })
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) {
            err.textContent = data.error || "Invalid key.";
            input.value = "";
            input.focus();
            return;
          }
          window.location.replace("/dashboard");
        } catch (e) {
          err.textContent = "Connection error.";
        } finally {
          btn.disabled = false;
          btn.textContent = "Continue";
        }
      });
    })();
  </script>
</body>
</html>`;
}

export function renderDashboardHtml(options: {
  ledgerName: string;
  version: string;
  instanceId: string;
}): string {
  const safeName = escapeHtml(options.ledgerName);
  const safeVersion = escapeHtml(options.version);
  const safeInstance = escapeHtml(options.instanceId);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <meta name="robots" content="noindex, nofollow" />
  <script>try{var s=localStorage.getItem("color-scheme");if(s==="light"||s==="dark"){document.querySelector('meta[name="color-scheme"]').content=s;}}catch(e){}</script>
  <title>${safeName} — Cognitive Dashboard v${safeVersion}</title>
  <link rel="icon" href="/favicon.ico" type="image/svg+xml" />
  <style>${DASHBOARD_STYLES}</style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div class="brand-group">
        <h1 class="brand-title">${safeName}</h1>
        <span class="pill pill-accent">v${safeVersion}</span>
        <span id="hdr-instance" class="pill">${safeInstance}</span>
        <span id="hdr-provider" class="pill">LLM: —</span>
        <span id="hdr-queue" class="pill">Queue: —</span>
      </div>
      <div class="topbar-actions">
        <button id="btn-refresh" type="button" class="btn">↻ Refresh</button>
        <button id="btn-theme-toggle" type="button" class="btn theme-toggle" aria-label="Toggle color scheme">
          <span class="icon-to-dark">☾ <span class="sr-only">Switch to dark theme</span>Dark</span>
          <span class="icon-to-light">☀ <span class="sr-only">Switch to light theme</span>Light</span>
        </button>
        <button id="btn-lock" type="button" class="btn">Sign out</button>
      </div>
    </header>

    <div id="global-status" class="status-banner" hidden></div>

    <main id="dashboard-main">
      <nav class="tabs-nav" role="tablist" aria-label="Cognitive Dashboard Sections">
        <button type="button" class="tab-btn" role="tab" data-tab="overview" aria-selected="true" aria-controls="panel-overview">1. Overview &amp; Health</button>
        <button type="button" class="tab-btn" role="tab" data-tab="explorer" aria-selected="false" aria-controls="panel-explorer">2. Memory &amp; L2 Explorer</button>
        <button type="button" class="tab-btn" role="tab" data-tab="triage" aria-selected="false" aria-controls="panel-triage">3. Sleep, Triage &amp; Outcomes</button>
        <button type="button" class="tab-btn" role="tab" data-tab="audit" aria-selected="false" aria-controls="panel-audit">4. Audit, Namespaces &amp; Jobs</button>
      </nav>

      <!-- TAB 1: OVERVIEW & HEALTH -->
      <section id="panel-overview" class="tab-panel active" role="tabpanel">
        <div id="kpi-grid" class="grid-kpi"></div>

        <div class="grid-2">
          <section class="panel" aria-labelledby="surfaces-heading">
            <div class="panel-header">
              <h2 id="surfaces-heading" class="panel-title">
                Connected Client Surfaces
                <button id="surfaces-fold-badge" type="button" class="pill pill-accent" data-action="toggle-surfaces-fold">0/0 Active ▾</button>
              </h2>
              <div class="chip-row">
                <button id="btn-toggle-hidden-clients" type="button" class="btn btn-sm" data-action="toggle-hidden-clients" hidden></button>
                <button id="btn-toggle-surfaces-fold" type="button" class="btn btn-sm" data-action="toggle-surfaces-fold" hidden></button>
              </div>
            </div>
            <div id="client-surfaces-list" class="fold-list"></div>
          </section>

          <section class="panel" aria-labelledby="engines-heading">
            <div class="panel-header">
              <h2 id="engines-heading" class="panel-title">
                Storage Engines &amp; Indexes
                <button id="databases-fold-badge" type="button" class="pill pill-ok" data-action="toggle-databases-fold">0/0 Active ▾</button>
              </h2>
              <button id="btn-toggle-databases-fold" type="button" class="btn btn-sm" data-action="toggle-databases-fold" hidden></button>
            </div>
            <div id="storage-engines-list" class="fold-list"></div>
          </section>
        </div>

        <div class="grid-2">
          <section class="panel" aria-labelledby="kg-heading">
            <div class="panel-header">
              <h2 id="kg-heading" class="panel-title">Temporal Knowledge Graph (Top Subgraph)</h2>
              <span class="fold-meta">Click a node to inspect edges &amp; evidence</span>
            </div>
            <div class="kg-wrap">
              <canvas id="kg-canvas"></canvas>
            </div>
            <div id="kg-inspector" style="margin-top:10px;"></div>
          </section>

          <section class="panel" aria-labelledby="recall-heading">
            <div class="panel-header">
              <h2 id="recall-heading" class="panel-title">Live Hybrid Recall Playground</h2>
              <span class="pill pill-info">FTS5 + Vectorize + KG + RRF</span>
            </div>
            <div class="filters-row">
              <input id="recall-query" type="search" placeholder="Query hybrid_recall..." style="flex:1 1 200px;" />
              <select id="recall-namespace" aria-label="Recall namespace"></select>
              <input id="recall-budget" type="number" value="2000" min="200" max="8000" style="width:90px;" aria-label="Token budget" />
              <button id="btn-recall-run" type="button" class="btn btn-primary">Recall</button>
            </div>
            <pre id="recall-output" class="code-block">Enter a query to inspect &lt;ledger_context&gt; compilation and telemetry.</pre>
          </section>
        </div>
      </section>

      <!-- TAB 2: L2 DRILL-DOWN (ABOVE) + SERVER-PAGINATED MEMORY EXPLORER -->
      <section id="panel-explorer" class="tab-panel" role="tabpanel">
        <section id="l2-drilldown-panel" class="panel" aria-labelledby="l2-heading">
          <div class="panel-header">
            <h2 id="l2-heading" class="panel-title">Tier-2 Immutable Event Store — L2 Event-Log Drill-Down (Read-Only)</h2>
            <span class="pill pill-info">PRAGMA query_only = ON</span>
          </div>
          <div class="filters-row">
            <select id="l2-mode" aria-label="L2 query mode">
              <option value="describe">describe (L2 stats)</option>
              <option value="search" selected>search (FTS5 / filters)</option>
              <option value="window">window (±radius around logId)</option>
              <option value="sql">sql (guarded SELECT)</option>
            </select>
            <input id="l2-query" type="search" placeholder="FTS5 search query..." style="flex:1 1 180px;" />
            <input id="l2-log-id" type="number" placeholder="logId" style="width:95px;" />
            <input id="l2-radius" type="number" value="5" min="1" max="50" style="width:72px;" aria-label="Window radius" />
            <input id="l2-session-id" type="text" placeholder="sessionId" style="width:140px;" />
            <input id="l2-client-id" type="text" placeholder="clientId" style="width:130px;" />
            <button id="btn-l2-run" type="button" class="btn btn-primary">Run L2 Query</button>
          </div>
          <div class="filters-row">
            <input id="l2-sql" type="text" placeholder="Guarded read-only SQL (e.g. SELECT log_id, event_type, client_id FROM episodic_logs ORDER BY log_id DESC LIMIT 10)" style="flex:1 1 100%;" />
          </div>
          <div id="l2-results"></div>
        </section>

        <section id="memory-explorer-panel" class="panel" aria-labelledby="explorer-heading">
          <div class="panel-header">
            <h2 id="explorer-heading" class="panel-title">Server-Paginated Memory Explorer &amp; Epistemic Governance</h2>
            <div class="chip-row">
              <button id="btn-send-selected-tab4" type="button" class="btn btn-sm btn-primary" hidden></button>
              <span id="exp-count-label" class="pill">0 memories</span>
            </div>
          </div>

          <div id="type-stat-grid" class="type-stat-grid"></div>

          <div class="table-scroll" style="margin-bottom:12px;">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Namespace</th>
                  <th>Semantic</th>
                  <th>Procedural</th>
                  <th>Episodic Digest</th>
                  <th>Total</th>
                </tr>
              </thead>
              <tbody id="ns-type-matrix-body"></tbody>
            </table>
          </div>

          <div class="filters-row">
            <input id="exp-query" type="search" placeholder="Search title, content, summary, or ID..." style="flex:1 1 200px;" />
            <select id="exp-namespace" aria-label="Filter namespace"></select>
            <select id="exp-type" aria-label="Filter memory type">
              <option value="">All Types</option>
              <option value="semantic">semantic</option>
              <option value="procedural">procedural</option>
              <option value="episodic_summary">episodic_summary</option>
            </select>
            <input id="exp-source-event-id" type="number" placeholder="L2 Source Event ID" style="width:145px;" />
            <select id="exp-l2-provenance" aria-label="L2 Provenance filter">
              <option value="all">L2 Provenance: All</option>
              <option value="with_l2">With L2 Links</option>
              <option value="without_l2">Without L2 Links</option>
            </select>
            <select id="exp-epistemic" aria-label="Epistemic status filter">
              <option value="all">Epistemic: All</option>
              <option value="validated">Validated (Val &gt; 0)</option>
              <option value="invalidated">Invalidated (Inv &gt; 0)</option>
              <option value="unvalidated">Unvalidated</option>
              <option value="failure_flagged">Failure-Audit Flagged</option>
            </select>
            <select id="exp-sort" aria-label="Sort order">
              <option value="updated_desc">Updated (Newest)</option>
              <option value="importance_desc">Importance (High → Low)</option>
              <option value="confidence_desc">Confidence (High → Low)</option>
              <option value="confidence_asc">Confidence (Low → High)</option>
              <option value="validated_desc">Most Validated</option>
              <option value="invalidated_desc">Most Invalidated</option>
              <option value="access_desc">Most Accessed</option>
            </select>
            <label class="chip-row" style="font-size:12px;">
              <input id="exp-retired" type="checkbox" /> Include Retired
            </label>
            <button id="btn-exp-search" type="button" class="btn btn-primary">Filter</button>
            <button id="btn-exp-reset" type="button" class="btn">Reset</button>
          </div>

          <div id="memory-cards-grid" class="memory-grid"></div>

          <div class="pagination-bar">
            <button id="btn-exp-prev" type="button" class="btn btn-sm" disabled>← Previous</button>
            <button id="btn-exp-next" type="button" class="btn btn-sm" disabled>Next →</button>
          </div>
        </section>
      </section>

      <!-- TAB 3: SLEEP, TRIAGE & OUTCOMES -->
      <section id="panel-triage" class="tab-panel" role="tabpanel">
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">Nocturnal Sleep Cycle &amp; Contradiction Watchdog</h2>
            <div class="chip-row">
              <button id="btn-run-consolidation" type="button" class="btn btn-primary">Run Consolidation Now</button>
              <button id="btn-run-audit-conflicts" type="button" class="btn">Run Contradiction Audit</button>
              <button id="btn-purge-episodic" type="button" class="btn btn-danger">Purge Consolidated L2 (&gt;72h)</button>
            </div>
          </div>
          <div id="sleep-status-line" class="fold-meta"></div>
        </section>

        <section class="panel" aria-labelledby="conflicts-heading">
          <div class="panel-header">
            <h2 id="conflicts-heading" class="panel-title">
              Contradiction &amp; Failure-Audit Triage (memory_conflicts)
              <span id="conflicts-counts-badge" class="pill pill-warn">Pending: 0</span>
            </h2>
            <div class="chip-row">
              <label for="conflicts-status-filter" class="fold-meta">Status Filter (persisted):</label>
              <select id="conflicts-status-filter">
                <option value="pending">Pending Only</option>
                <option value="resolved">Resolved Only</option>
                <option value="all">All</option>
              </select>
            </div>
          </div>
          <div id="conflicts-list" class="card-list"></div>
        </section>

        <div class="grid-2">
          <section class="panel">
            <div class="panel-header">
              <h2 class="panel-title">Recent L2 Episodic Logs</h2>
              <span class="fold-meta">1-click cross-tab L2 drill-down</span>
            </div>
            <div id="tab3-episodic-list" class="card-list"></div>
          </section>

          <section class="panel">
            <div class="panel-header">
              <h2 class="panel-title">Active ADRs (L0 Normative Decisions)</h2>
            </div>
            <div id="tab3-decisions-list" class="card-list"></div>
          </section>
        </div>

        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">Verified Task Outcomes Ledger</h2>
          </div>
          <div class="filters-row">
            <select id="outcome-ns" aria-label="Outcome namespace"></select>
            <input id="outcome-task-type" type="text" placeholder="taskType (e.g. ops, bugfix)" style="width:160px;" />
            <select id="outcome-status" aria-label="Outcome status">
              <option value="success">success</option>
              <option value="partial">partial</option>
              <option value="failure">failure</option>
              <option value="abandoned">abandoned</option>
            </select>
            <input id="outcome-query" type="text" placeholder="Task / query summary" style="flex:1 1 180px;" />
            <input id="outcome-summary" type="text" placeholder="Result summary..." style="flex:1 1 220px;" />
            <button id="btn-record-outcome" type="button" class="btn btn-ok">Record Outcome</button>
          </div>
          <div id="tab3-outcomes-list" class="card-list"></div>
        </section>
      </section>

      <!-- TAB 4: AUDIT, DIRECT NAMESPACE REASSIGNMENT & MAINTENANCE JOBS -->
      <section id="panel-audit" class="tab-panel" role="tabpanel">
        <section class="panel" aria-labelledby="reassign-heading">
          <div class="panel-header">
            <h2 id="reassign-heading" class="panel-title">Direct Namespace Classification Override &amp; Persistence</h2>
            <span class="pill pill-accent">Atomic SQLite + FTS5 · Vectorize Sync · LIFO Rollback</span>
          </div>
          <div class="filters-row">
            <input id="tab4-memory-ids" type="text" placeholder="Memory IDs (comma/space separated — or select in Tab 2)" style="flex:1 1 280px;" />
            <input id="tab4-event-ids" type="text" placeholder="L2 Source Event IDs (e.g. 12, 13)" style="flex:1 1 200px;" />
            <input id="tab4-decision-ids" type="text" placeholder="Decision / ADR IDs" style="flex:1 1 180px;" />
          </div>
          <div class="filters-row">
            <label for="tab4-target-ns" class="fold-meta"><strong>Target Namespace:</strong></label>
            <select id="tab4-target-ns"></select>
            <label class="chip-row" style="font-size:12px;"><input id="tab4-reindex" type="checkbox" checked /> Reindex Vectorize</label>
            <label class="chip-row" style="font-size:12px;"><input id="tab4-update-edges" type="checkbox" checked /> Update KG Edges</label>
            <label class="chip-row" style="font-size:12px;"><input id="tab4-allow-protected" type="checkbox" /> Allow Protected</label>
            <button id="btn-tab4-dryrun" type="button" class="btn">Preview Dry-Run</button>
            <button id="btn-tab4-apply" type="button" class="btn btn-primary">Apply &amp; Persist</button>
          </div>
          <pre id="tab4-reassign-output" class="code-block">Preview a Dry-Run to inspect matched memories, decisions, and namespace transitions before persisting.</pre>
        </section>

        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">Before/After Mutation Diff Stream &amp; Strict LIFO Rollback</h2>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Op</th>
                  <th>Namespace</th>
                  <th>Memory / Title</th>
                  <th>Client / Timestamp</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody id="tab4-mutations-body"></tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">Async Maintenance Jobs</h2>
            <button id="btn-job-reindex" type="button" class="btn btn-sm btn-primary">Run Reindex &amp; FTS5 Rebuild</button>
          </div>
          <div id="tab4-jobs-list" class="card-list"></div>
        </section>
      </section>
    </main>
  </div>

  <!-- Native Modal <dialog> for Tab 2 Memory Inspection & Inline Governance -->
  <dialog id="memory-modal" closedby="any" aria-labelledby="modal-title">
    <div class="modal-header">
      <h1 id="modal-title">Memory Inspection</h1>
      <form method="dialog">
        <button type="submit" class="btn btn-sm" autofocus>✕ Close</button>
      </form>
    </div>
    <div class="modal-body">
      <div class="filters-row" style="margin-bottom:0;">
        <button id="btn-modal-validate-confirm" type="button" class="btn btn-sm btn-ok">✓ Confirm</button>
        <button id="btn-modal-validate-weaken" type="button" class="btn btn-sm">⚠ Weaken</button>
        <button id="btn-modal-validate-invalid" type="button" class="btn btn-sm btn-danger">✕ Invalid</button>
        <select id="modal-move-ns" aria-label="Target namespace"></select>
        <button id="btn-modal-move-ns" type="button" class="btn btn-sm btn-primary">Move Namespace &amp; Persist</button>
        <button id="btn-modal-audit-memory" type="button" class="btn btn-sm">Audit Contradictions</button>
        <button id="btn-modal-retire" type="button" class="btn btn-sm btn-danger">Soft Retire</button>
      </div>
      <div id="modal-body-content" class="card-list"></div>
    </div>
  </dialog>

  <script>${DASHBOARD_CLIENT_SCRIPT}</script>
</body>
</html>`;
}
