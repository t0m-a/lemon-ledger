/**
 * Client-side controller script for Lemon Ledger v0.2 Cognitive Dashboard.
 * Strictly XSS-escaped, WAF-safe (multiplexes all AJAX over POST /mcp?noc=<action>),
 * system-aware Swiss Light/Dark Mode synced across tabs, and native <dialog> modal.
 */

export const DASHBOARD_CLIENT_SCRIPT = `
(function () {
  "use strict";

  const VISIBLE_SURFACES_DEFAULT = 2;
  const VISIBLE_DATABASES_DEFAULT = 3;
  const TOKEN_STORAGE_KEY = "lemon_ledger_bearer_token";
  const CONFLICTS_FILTER_KEY = "lemon_ledger_conflicts_filter";
  const HIDDEN_CLIENTS_KEY = "lemon_ledger_hidden_clients";

  let SNAPSHOT = null;
  let surfacesExpanded = false;
  let databasesExpanded = false;
  let showHiddenClients = false;
  let explorerOffset = 0;
  const EXPLORER_LIMIT = 24;
  const selectedMemoryIds = new Set();
  let currentModalMemoryId = null;
  let kgNodePositions = [];

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtTime(epochSec) {
    if (!epochSec) return "—";
    const ms = epochSec > 1e12 ? epochSec : epochSec * 1000;
    try {
      return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z";
    } catch {
      return String(epochSec);
    }
  }

  function safeStorageGet(store, key, fallback) {
    try {
      const v = store.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }

  function safeStorageSet(store, key, val) {
    try {
      store.setItem(key, val);
    } catch {}
  }

  function safeStorageRemove(store, key) {
    try {
      store.removeItem(key);
    } catch {}
  }

  function getHiddenClients() {
    try {
      const raw = safeStorageGet(localStorage, HIDDEN_CLIENTS_KEY, "[]");
      const arr = JSON.parse(raw);
      return new Set(Array.isArray(arr) ? arr.map(String) : []);
    } catch {
      return new Set();
    }
  }

  function saveHiddenClients(set) {
    safeStorageSet(localStorage, HIDDEN_CLIENTS_KEY, JSON.stringify(Array.from(set)));
  }

  function getToken() {
    return safeStorageGet(sessionStorage, TOKEN_STORAGE_KEY, "").trim();
  }

  function setStatus(message, kind) {
    const el = document.getElementById("global-status");
    if (!el) return;
    if (!message) {
      el.hidden = true;
      el.textContent = "";
      el.className = "status-banner";
      return;
    }
    el.hidden = false;
    el.textContent = message;
    el.className = "status-banner" + (kind ? " " + kind : "");
  }

  /* ── Theme Toggle (Two-State System-Aware Swiss Light/Dark Mode) ── */
  function getSystemScheme() {
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  function applyThemeMeta(scheme) {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.content = scheme === "light" || scheme === "dark" ? scheme : "light dark";
    }
    requestAnimationFrame(drawKnowledgeGraph);
  }

  function toggleColorScheme() {
    const stored = safeStorageGet(localStorage, "color-scheme", null);
    const system = getSystemScheme();
    const rendered = stored === "light" || stored === "dark" ? stored : system;
    const target = rendered === "dark" ? "light" : "dark";
    if (target === system) {
      safeStorageRemove(localStorage, "color-scheme");
      applyThemeMeta("light dark");
    } else {
      safeStorageSet(localStorage, "color-scheme", target);
      applyThemeMeta(target);
    }
  }

  window.addEventListener("storage", function (ev) {
    if (ev.key === "color-scheme") {
      applyThemeMeta(ev.newValue || "light dark");
    }
    if (ev.key === CONFLICTS_FILTER_KEY) {
      syncConflictsFilterSelect();
      renderConflicts();
    }
  });

  if (window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    if (mq.addEventListener) {
      mq.addEventListener("change", function () {
        requestAnimationFrame(drawKnowledgeGraph);
      });
    }
  }

  /* ── WAF-Safe POST /mcp?noc=<action> Helper ── */
  async function nocCall(action, payload) {
    const token = getToken();
    if (!token) {
      setStatus("Enter your MCP Bearer Token to unlock the Cognitive Dashboard.", "error");
      throw new Error("Missing Bearer token");
    }
    const res = await fetch("/mcp?noc=" + encodeURIComponent(action), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + token,
        "X-Ledger-Client-Id": "dashboard-operator"
      },
      body: JSON.stringify(payload || {})
    });
    const data = await res.json().catch(function () {
      return { ok: false, error: "Invalid JSON response (" + res.status + ")" };
    });
    if (data && data.authError) {
      setStatus("Authentication failed: " + (data.error || "Invalid Bearer token"), "error");
      throw new Error(data.error || "Unauthorized");
    }
    if (!res.ok || (data && data.ok === false)) {
      const msg = (data && data.error) || "Action '" + action + "' failed (" + res.status + ")";
      setStatus(msg, "error");
      throw new Error(msg);
    }
    return data;
  }

  /* ── Tabs Navigation ── */
  function activateTab(tabId) {
    document.querySelectorAll(".tab-btn").forEach(function (btn) {
      const active = btn.dataset.tab === tabId;
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".tab-panel").forEach(function (panel) {
      panel.classList.toggle("active", panel.id === "panel-" + tabId);
    });
    if (tabId === "overview") {
      requestAnimationFrame(drawKnowledgeGraph);
    }
    if (tabId === "explorer" && SNAPSHOT) {
      loadExplorerMemories();
    }
    if (tabId === "audit") {
      syncSelectedToTab4();
    }
  }

  /* ── Dashboard Refresh & Renderers ── */
  async function refreshDashboard() {
    setStatus("Refreshing ledger snapshot...", "");
    try {
      const res = await nocCall("dashboard", {});
      SNAPSHOT = res.snapshot || res;
      document.getElementById("dashboard-main").hidden = false;
      setStatus("", "");
      populateNamespaceSelects();
      renderHeaderBadges();
      renderOverview();
      renderExplorerSummary();
      renderConflicts();
      renderSleepAndOutcomes();
      renderAuditAndJobs();
      if (document.getElementById("panel-explorer").classList.contains("active")) {
        await loadExplorerMemories();
      }
    } catch (err) {
      // Status banner already updated by nocCall
    }
  }

  function renderHeaderBadges() {
    if (!SNAPSHOT) return;
    const h = SNAPSHOT.health;
    document.getElementById("hdr-instance").textContent = h.instanceId;
    document.getElementById("hdr-provider").textContent = "LLM: " + h.llmProvider;
    const qEl = document.getElementById("hdr-queue");
    qEl.textContent = h.queueEnabled ? "Queue: Active" : "Queue: Sync Fallback";
    qEl.className = "pill " + (h.queueEnabled ? "pill-ok" : "pill-warn");
  }

  function populateNamespaceSelects() {
    if (!SNAPSHOT) return;
    const nss = SNAPSHOT.configuredNamespaces || ["global"];
    const fill = function (selectId, includeAll) {
      const sel = document.getElementById(selectId);
      if (!sel) return;
      const prev = sel.value;
      const opts = [];
      if (includeAll) opts.push('<option value="all">All Namespaces</option>');
      for (const ns of nss) {
        opts.push('<option value="' + esc(ns) + '">' + esc(ns) + "</option>");
      }
      sel.innerHTML = opts.join("");
      if (prev && Array.from(sel.options).some(function (o) { return o.value === prev; })) {
        sel.value = prev;
      }
    };
    fill("exp-namespace", true);
    fill("recall-namespace", false);
    fill("tab4-target-ns", false);
    fill("outcome-ns", false);
    fill("modal-move-ns", false);
  }

  function renderOverview() {
    if (!SNAPSHOT) return;
    const c = SNAPSHOT.health.counts;
    const kpis = [
      { label: "Active Memories (L1)", value: c.activeMemories, sub: c.supersededMemories + " retired" },
      { label: "Knowledge Graph", value: c.entities + " / " + c.activeEdges, sub: "entities / active edges" },
      { label: "Active ADRs (L0)", value: c.activeDecisions, sub: "normative decisions" },
      { label: "Episodic Buffer (L2)", value: c.pendingEpisodicLogs, sub: SNAPSHOT.l2Stats.totalEvents + " total logged" },
      { label: "Pending Conflicts", value: SNAPSHOT.conflictCounts.pending, sub: SNAPSHOT.conflictCounts.resolved + " resolved" },
      { label: "Outcomes & Audits", value: c.outcomes, sub: c.mutations + " mutations · " + c.validations + " validations" }
    ];
    document.getElementById("kpi-grid").innerHTML = kpis
      .map(function (k) {
        return (
          '<div class="kpi-card">' +
          '<div class="kpi-label">' + esc(k.label) + "</div>" +
          '<div class="kpi-value">' + esc(k.value) + "</div>" +
          '<div class="kpi-sub">' + esc(k.sub) + "</div>" +
          "</div>"
        );
      })
      .join("");

    renderClientSurfacesFold();
    renderStorageEnginesFold();
    requestAnimationFrame(drawKnowledgeGraph);
  }

  function renderClientSurfacesFold() {
    if (!SNAPSHOT) return;
    const hidden = getHiddenClients();
    const all = SNAPSHOT.clientSurfaces || [];
    const visibleList = showHiddenClients
      ? all
      : all.filter(function (s) { return !hidden.has(s.clientId); });
    const hiddenCount = all.length - all.filter(function (s) { return !hidden.has(s.clientId); }).length;

    const shownCount = surfacesExpanded
      ? visibleList.length
      : Math.min(VISIBLE_SURFACES_DEFAULT, visibleList.length);
    const badge = document.getElementById("surfaces-fold-badge");
    badge.textContent = shownCount + "/" + visibleList.length + " Active " + (surfacesExpanded ? "▴" : "▾");

    const toggleBtn = document.getElementById("btn-toggle-surfaces-fold");
    toggleBtn.hidden = visibleList.length <= VISIBLE_SURFACES_DEFAULT;
    toggleBtn.textContent = surfacesExpanded
      ? "Show top " + VISIBLE_SURFACES_DEFAULT + " surfaces"
      : "Show all " + visibleList.length + " surfaces";

    const restoreBtn = document.getElementById("btn-toggle-hidden-clients");
    restoreBtn.hidden = hiddenCount === 0;
    restoreBtn.textContent = showHiddenClients
      ? "Hide decommissioned (" + hiddenCount + ")"
      : "Show hidden (" + hiddenCount + ")";

    const listEl = document.getElementById("client-surfaces-list");
    if (visibleList.length === 0) {
      listEl.innerHTML = '<div class="fold-meta">No client surfaces observed yet. Send requests with <code>X-Ledger-Client-Id</code>.</div>';
      return;
    }

    listEl.innerHTML = visibleList
      .map(function (s, idx) {
        const isFolded = !surfacesExpanded && idx >= VISIBLE_SURFACES_DEFAULT;
        const isHidden = hidden.has(s.clientId);
        return (
          '<div class="fold-row' + (isFolded ? " folded-hidden" : "") + '">' +
          '<div>' +
          '<strong>' + esc(s.clientId) + "</strong> " +
          (isHidden ? '<span class="pill pill-warn">Hidden</span>' : "") +
          '<div class="fold-meta">' +
          s.mutationsCount + " mutations · " + s.episodicCount + " episodic · " +
          s.outcomesCount + " outcomes · last seen " + esc(fmtTime(s.lastSeenAt)) +
          "</div>" +
          "</div>" +
          '<div class="chip-row">' +
          '<span class="pill pill-accent">' + s.totalEvents + " ops</span>" +
          '<button type="button" class="btn btn-sm" data-action="toggle-hide-client" data-client-id="' + esc(s.clientId) + '">' +
          (isHidden ? "Restore" : "Hide") +
          "</button>" +
          "</div>" +
          "</div>"
        );
      })
      .join("");
  }

  function renderStorageEnginesFold() {
    if (!SNAPSHOT) return;
    const engines = SNAPSHOT.storageEngines || [];
    const activeTotal = engines.filter(function (e) { return e.status === "active"; }).length;
    const shownCount = databasesExpanded
      ? engines.length
      : Math.min(VISIBLE_DATABASES_DEFAULT, engines.length);
    const badge = document.getElementById("databases-fold-badge");
    badge.textContent = shownCount + "/" + engines.length + " (" + activeTotal + " Active) " + (databasesExpanded ? "▴" : "▾");

    const toggleBtn = document.getElementById("btn-toggle-databases-fold");
    toggleBtn.hidden = engines.length <= VISIBLE_DATABASES_DEFAULT;
    toggleBtn.textContent = databasesExpanded
      ? "Show top " + VISIBLE_DATABASES_DEFAULT + " engines"
      : "Show all " + engines.length + " engines";

    document.getElementById("storage-engines-list").innerHTML = engines
      .map(function (e, idx) {
        const isFolded = !databasesExpanded && idx >= VISIBLE_DATABASES_DEFAULT;
        const pillClass =
          e.status === "active" ? "pill-ok" : e.status === "optional_unbound" ? "pill-warn" : "";
        return (
          '<div class="fold-row' + (isFolded ? " folded-hidden" : "") + '">' +
          '<div>' +
          '<strong>' + esc(e.name) + "</strong> " +
          '<span class="pill ' + pillClass + '">' + esc(e.status) + "</span>" +
          '<div class="fold-meta">' + esc(e.engine) + " — " + esc(e.detail) + "</div>" +
          "</div>" +
          '<span class="pill">' + esc(e.count) + "</span>" +
          "</div>"
        );
      })
      .join("");
  }

  /* ── Interactive CSS-Variable-Driven Knowledge Graph Canvas ── */
  function drawKnowledgeGraph() {
    const canvas = document.getElementById("kg-canvas");
    if (!canvas || !SNAPSHOT) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 640;
    const height = canvas.clientHeight || 300;
    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const styles = getComputedStyle(document.documentElement);
    const bgColor = styles.getPropertyValue("--kg-bg").trim() || "#f4f5f2";
    const edgeColor = styles.getPropertyValue("--kg-edge").trim() || "#9ca3af";
    const strokeColor = styles.getPropertyValue("--kg-node-stroke").trim() || "#ffffff";
    const labelColor = styles.getPropertyValue("--kg-label").trim() || "#1f2937";
    const accentColor = styles.getPropertyValue("--accent").trim() || "#b45309";
    const infoColor = styles.getPropertyValue("--info").trim() || "#1d4ed8";
    const okColor = styles.getPropertyValue("--ok").trim() || "#15803d";

    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);

    const nodes = (SNAPSHOT.graph && SNAPSHOT.graph.nodes) || [];
    const edges = (SNAPSHOT.graph && SNAPSHOT.graph.edges) || [];
    kgNodePositions = [];

    if (nodes.length === 0) {
      ctx.fillStyle = labelColor;
      ctx.font = "13px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("No Knowledge Graph entities yet. Store facts with triples to populate.", width / 2, height / 2);
      return;
    }

    const cx = width / 2;
    const cy = height / 2;
    const rx = Math.max(80, width * 0.39);
    const ry = Math.max(60, height * 0.37);
    const posById = new Map();

    nodes.forEach(function (node, i) {
      const ring = i < 12 ? 0.55 : 0.95;
      const angle = (i / Math.max(1, nodes.length)) * Math.PI * 2 - Math.PI / 2;
      const x = cx + Math.cos(angle) * rx * ring;
      const y = cy + Math.sin(angle) * ry * ring;
      const r = Math.max(6, Math.min(14, 6 + (node.pagerank_score || 1) * 2.5));
      const pos = { x: x, y: y, r: r, node: node };
      posById.set(node.entity_id, pos);
      kgNodePositions.push(pos);
    });

    ctx.strokeStyle = edgeColor;
    ctx.lineWidth = 1.2;
    edges.forEach(function (edge) {
      const a = posById.get(edge.source_entity);
      const b = posById.get(edge.target_entity);
      if (!a || !b) return;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    });

    ctx.font = "11px ui-sans-serif, system-ui, sans-serif";
    ctx.textAlign = "center";
    kgNodePositions.forEach(function (p) {
      const t = p.node.entity_type;
      ctx.fillStyle = t === "service" || t === "domain" ? accentColor : t === "project" ? okColor : infoColor;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = labelColor;
      const lbl = p.node.canonical_name.length > 22
        ? p.node.canonical_name.slice(0, 21) + "…"
        : p.node.canonical_name;
      ctx.fillText(lbl, p.x, p.y + p.r + 12);
    });
  }

  function inspectKgNode(node) {
    const inspector = document.getElementById("kg-inspector");
    if (!inspector || !SNAPSHOT) return;
    const edges = (SNAPSHOT.graph.edges || []).filter(function (e) {
      return e.source_entity === node.entity_id || e.target_entity === node.entity_id;
    });
    inspector.innerHTML =
      '<div class="item-card">' +
      '<div><strong>' + esc(node.canonical_name) + '</strong> <span class="pill">' + esc(node.entity_type) + '</span> <span class="pill pill-accent">' + esc(node.namespace) + '</span> <span class="pill">PR ' + Number(node.pagerank_score || 0).toFixed(2) + '</span></div>' +
      '<div class="memory-meta-line">' + esc(node.entity_id) + '</div>' +
      (edges.length === 0
        ? '<div class="fold-meta">No active edges in top subgraph.</div>'
        : edges.slice(0, 8).map(function (e) {
            return (
              '<div class="fold-meta">' +
              esc(e.subject_name) + " —[<strong>" + esc(e.relation) + "</strong>]→ " + esc(e.object_name) +
              (e.evidence_memory_id
                ? ' <button type="button" class="btn btn-sm" data-action="inspect-memory" data-memory-id="' + esc(e.evidence_memory_id) + '">Inspect Evidence</button>'
                : "") +
              "</div>"
            );
          }).join("")) +
      "</div>";
  }

  /* ── Tab 1: Live Hybrid Recall ── */
  async function runLiveRecall() {
    const query = document.getElementById("recall-query").value.trim();
    if (!query) return;
    const namespace = document.getElementById("recall-namespace").value;
    const tokenBudget = Number(document.getElementById("recall-budget").value) || 2000;
    const out = document.getElementById("recall-output");
    out.textContent = "Running hybrid_recall (FTS5 + Vectorize + KG + RRF + Reranker)...";
    try {
      const res = await nocCall("recall", {
        query: query,
        namespace: namespace,
        tokenBudget: tokenBudget,
        explain: true,
        readOnly: true
      });
      const r = res.result || res;
      out.textContent =
        "Telemetry: lexical=" + r.telemetry.lexicalCount +
        " vector=" + r.telemetry.vectorCount +
        " reranked=" + r.telemetry.reranked +
        " tokens=" + r.estimatedTokens + "/" + r.tokenBudget +
        " latency=" + r.telemetry.latencyMs + "ms\\n\\n" +
        (r.contextXml || "(empty)");
    } catch (err) {
      out.textContent = "Recall failed: " + (err && err.message ? err.message : String(err));
    }
  }

  /* ── Tab 2: Tier-2 L2 Event-Log Drill-Down (Above Memory Explorer) ── */
  async function runL2Drilldown(overrideParams) {
    const mode = (overrideParams && overrideParams.mode) || document.getElementById("l2-mode").value;
    if (overrideParams && overrideParams.mode) {
      document.getElementById("l2-mode").value = overrideParams.mode;
    }
    const payload = {
      mode: mode,
      query: (overrideParams && overrideParams.query !== undefined) ? overrideParams.query : document.getElementById("l2-query").value.trim() || undefined,
      logId: (overrideParams && overrideParams.logId !== undefined) ? overrideParams.logId : (Number(document.getElementById("l2-log-id").value) || undefined),
      windowRadius: (overrideParams && overrideParams.windowRadius !== undefined) ? overrideParams.windowRadius : (Number(document.getElementById("l2-radius").value) || 5),
      sessionId: document.getElementById("l2-session-id").value.trim() || undefined,
      clientId: document.getElementById("l2-client-id").value.trim() || undefined,
      sql: document.getElementById("l2-sql").value.trim() || undefined,
      limit: 25
    };
    if (overrideParams && overrideParams.logId) {
      document.getElementById("l2-log-id").value = String(overrideParams.logId);
    }

    const container = document.getElementById("l2-results");
    container.innerHTML = '<div class="fold-meta">Querying Tier-2 Event Store...</div>';
    try {
      const res = await nocCall("query_event_log", payload);
      const data = res.result || res;
      if (data.mode === "describe") {
        container.innerHTML =
          '<div class="chip-row">' +
          '<span class="pill pill-accent">Total: ' + esc(data.totalEvents) + "</span>" +
          '<span class="pill pill-warn">Pending: ' + esc(data.pendingEvents) + "</span>" +
          '<span class="pill pill-ok">Consolidated: ' + esc(data.consolidatedEvents) + "</span>" +
          '<span class="pill pill-danger">Quarantined: ' + esc(data.quarantinedEvents) + "</span>" +
          '<span class="pill pill-info">FTS5 Synced: ' + esc(data.ftsSyncedEvents) + "</span>" +
          "</div>";
        return;
      }
      if (data.mode === "sql") {
        const cols = data.columns || [];
        const rows = data.rows || [];
        if (rows.length === 0) {
          container.innerHTML = '<div class="fold-meta">0 rows returned.</div>';
          return;
        }
        container.innerHTML =
          '<div class="table-scroll"><table class="data-table"><thead><tr>' +
          cols.map(function (c) { return "<th>" + esc(c) + "</th>"; }).join("") +
          "</tr></thead><tbody>" +
          rows.map(function (row) {
            return "<tr>" + cols.map(function (c) { return "<td>" + esc(row[c]) + "</td>"; }).join("") + "</tr>";
          }).join("") +
          "</tbody></table></div>";
        return;
      }
      const events = data.events || [];
      if (events.length === 0) {
        container.innerHTML = '<div class="fold-meta">No matching episodic events found.</div>';
        return;
      }
      container.innerHTML =
        '<div class="card-list">' +
        events.map(function (ev) {
          return (
            '<div class="item-card">' +
            '<div class="memory-card-head">' +
            '<div class="chip-row">' +
            '<span class="pill pill-info">episodic:' + esc(ev.log_id) + "</span>" +
            '<span class="pill">' + esc(ev.event_type) + "</span>" +
            '<span class="pill">' + esc(ev.client_id) + "</span>" +
            '<span class="pill ' + (ev.consolidated === 1 ? "pill-ok" : ev.consolidated === 2 ? "pill-danger" : "pill-warn") + '">' +
            (ev.consolidated === 1 ? "consolidated" : ev.consolidated === 2 ? "quarantined" : "pending") +
            "</span>" +
            "</div>" +
            '<div class="chip-row">' +
            '<button type="button" class="btn btn-sm" data-action="filter-by-l2" data-log-id="' + esc(ev.log_id) + '">Filter Memories</button>' +
            '<button type="button" class="btn btn-sm" data-action="l2-window" data-log-id="' + esc(ev.log_id) + '">Window ±5</button>' +
            "</div>" +
            "</div>" +
            '<div class="memory-meta-line">Session: ' + esc(ev.session_id) + " · " + esc(fmtTime(ev.created_at)) + "</div>" +
            '<div class="memory-snippet">' + esc(ev.payload.slice(0, 420)) + (ev.payload.length > 420 ? "…" : "") + "</div>" +
            "</div>"
          );
        }).join("") +
        "</div>";
    } catch (err) {
      container.innerHTML = '<div class="status-banner error">' + esc(err && err.message ? err.message : String(err)) + "</div>";
    }
  }

  /* ── Tab 2: Server-Paginated Memory Explorer & Epistemic Governance ── */
  function renderExplorerSummary() {
    if (!SNAPSHOT) return;
    const tc = SNAPSHOT.typeCounts;
    document.getElementById("type-stat-grid").innerHTML = [
      { type: "", label: "All Active", count: tc.semantic + tc.procedural + tc.episodic_summary },
      { type: "semantic", label: "Semantic", count: tc.semantic },
      { type: "procedural", label: "Procedural", count: tc.procedural },
      { type: "episodic_summary", label: "Episodic Digest", count: tc.episodic_summary }
    ].map(function (item) {
      return (
        '<button type="button" class="type-stat-card" data-action="filter-type" data-memory-type="' + esc(item.type) + '">' +
        '<div class="kpi-label">' + esc(item.label) + "</div>" +
        '<div class="kpi-value">' + esc(item.count) + "</div>" +
        "</button>"
      );
    }).join("");

    const matrix = SNAPSHOT.namespaceTypeMatrix || [];
    document.getElementById("ns-type-matrix-body").innerHTML = matrix
      .map(function (r) {
        return (
          "<tr>" +
          '<td><button type="button" class="btn btn-sm" data-action="filter-ns" data-namespace="' + esc(r.namespace) + '">' + esc(r.namespace) + "</button></td>" +
          "<td>" + esc(r.semantic) + "</td>" +
          "<td>" + esc(r.procedural) + "</td>" +
          "<td>" + esc(r.episodic_summary) + "</td>" +
          "<td><strong>" + esc(r.total) + "</strong></td>" +
          "</tr>"
        );
      })
      .join("");
  }

  async function loadExplorerMemories() {
    const query = document.getElementById("exp-query").value.trim();
    const namespace = document.getElementById("exp-namespace").value;
    const memoryType = document.getElementById("exp-type").value;
    const sourceEventIdRaw = document.getElementById("exp-source-event-id").value.trim();
    const sourceEventId = /^\d+$/.test(sourceEventIdRaw) ? Number(sourceEventIdRaw) : undefined;
    const hasSourceEvents = document.getElementById("exp-l2-provenance").value;
    const validationState = document.getElementById("exp-epistemic").value;
    const sortBy = document.getElementById("exp-sort").value;
    const includeRetired = document.getElementById("exp-retired").checked;

    const grid = document.getElementById("memory-cards-grid");
    grid.innerHTML = '<div class="fold-meta">Loading memories...</div>';
    try {
      const res = await nocCall("search_memories", {
        query: query || undefined,
        namespace: namespace !== "all" ? namespace : undefined,
        memoryType: memoryType || undefined,
        sourceEventId: sourceEventId,
        hasSourceEvents: hasSourceEvents,
        validationState: validationState,
        sortBy: sortBy,
        includeRetired: includeRetired,
        offset: explorerOffset,
        limit: EXPLORER_LIMIT
      });
      const data = res.result || res;
      const items = data.items || [];
      document.getElementById("exp-count-label").textContent =
        "Showing " + (items.length ? explorerOffset + 1 : 0) + "–" + (explorerOffset + items.length) + " of " + data.total;
      document.getElementById("btn-exp-prev").disabled = explorerOffset <= 0;
      document.getElementById("btn-exp-next").disabled = !data.hasMore;

      if (items.length === 0) {
        grid.innerHTML = '<div class="fold-meta">No memories match the active filters.</div>';
        return;
      }

      grid.innerHTML = items.map(function (m) {
        const checked = selectedMemoryIds.has(m.id) ? " checked" : "";
        const l2Chips = (m.sourceEventIds || []).slice(0, 6).map(function (id) {
          return '<button type="button" class="l2-chip" data-action="l2-window" data-log-id="' + esc(id) + '">L2: episodic:' + esc(id) + "</button>";
        }).join("");
        return (
          '<article class="memory-card">' +
          '<div class="memory-card-head">' +
          '<label class="chip-row" style="cursor:pointer;">' +
          '<input type="checkbox" data-action="select-memory" data-memory-id="' + esc(m.id) + '"' + checked + ' />' +
          '<h3 class="memory-card-title">' + esc(m.title) + "</h3>" +
          "</label>" +
          '<button type="button" class="btn btn-sm btn-primary" data-action="inspect-memory" data-memory-id="' + esc(m.id) + '">Inspect</button>' +
          "</div>" +
          '<div class="chip-row">' +
          '<span class="pill pill-accent">' + esc(m.namespace) + "</span>" +
          '<span class="pill">' + esc(m.memory_type) + "</span>" +
          '<span class="pill">Conf ' + Number(m.confidence).toFixed(2) + "</span>" +
          '<span class="pill">Imp ' + Number(m.importance).toFixed(2) + "</span>" +
          (m.validated_count > 0 ? '<span class="pill pill-ok">Val ×' + esc(m.validated_count) + "</span>" : "") +
          (m.invalidated_count > 0 ? '<span class="pill pill-danger">Inv ×' + esc(m.invalidated_count) + "</span>" : "") +
          (m.failureAuditCount > 0 ? '<span class="pill pill-danger">FAILURE AUDIT</span>' : "") +
          (m.pendingConflictsCount > 0 ? '<span class="pill pill-warn">CONFLICT ×' + esc(m.pendingConflictsCount) + "</span>" : "") +
          (m.superseded_by ? '<span class="pill pill-danger">RETIRED</span>' : "") +
          "</div>" +
          '<div class="memory-meta-line">ID: ' + esc(m.id) + "</div>" +
          (m.source_uri ? '<div class="memory-meta-line">URI: ' + esc(m.source_uri) + "</div>" : "") +
          (l2Chips ? '<div class="chip-row">' + l2Chips + "</div>" : "") +
          '<div class="memory-snippet">' + esc((m.summary || m.content || "").slice(0, 220)) + "</div>" +
          "</article>"
        );
      }).join("");
      updateSelectionBadge();
    } catch (err) {
      grid.innerHTML = '<div class="status-banner error">' + esc(err && err.message ? err.message : String(err)) + "</div>";
    }
  }

  function updateSelectionBadge() {
    const btn = document.getElementById("btn-send-selected-tab4");
    if (!btn) return;
    btn.hidden = selectedMemoryIds.size === 0;
    btn.textContent = "Reassign " + selectedMemoryIds.size + " Selected in Tab 4 →";
  }

  /* ── Native <dialog> Inline Inspection & Governance Modal ── */
  async function openMemoryModal(memoryId) {
    currentModalMemoryId = memoryId;
    const dialog = document.getElementById("memory-modal");
    const bodyEl = document.getElementById("modal-body-content");
    document.getElementById("modal-title").textContent = "Loading memory...";
    bodyEl.innerHTML = '<div class="fold-meta">Fetching memory detail and L2 provenance...</div>';
    if (!dialog.open) {
      dialog.showModal();
    }
    try {
      const res = await nocCall("get_memory", { memoryId: memoryId });
      const detail = res.detail || res;
      if (!detail || !detail.memory) {
        document.getElementById("modal-title").textContent = "Memory not found";
        bodyEl.innerHTML = '<div class="status-banner error">Memory ID not found.</div>';
        return;
      }
      const m = detail.memory;
      document.getElementById("modal-title").textContent = m.title;
      const moveSel = document.getElementById("modal-move-ns");
      if (moveSel) moveSel.value = m.namespace;

      const l2Html = (detail.linkedEvents || []).length === 0
        ? '<div class="fold-meta">No L2 episodic source events linked.</div>'
        : detail.linkedEvents.map(function (ev) {
            return (
              '<div class="item-card">' +
              '<div class="memory-card-head">' +
              '<span class="pill pill-info">episodic:' + esc(ev.log_id) + ' (' + esc(ev.event_type) + ')</span>' +
              '<button type="button" class="btn btn-sm" data-action="modal-l2-window" data-log-id="' + esc(ev.log_id) + '">Window ±5</button>' +
              "</div>" +
              '<div class="memory-snippet">' + esc(ev.payload.slice(0, 300)) + "</div>" +
              "</div>"
            );
          }).join("");

      const confHtml = (detail.linkedConflicts || []).length === 0
        ? '<div class="fold-meta">No linked conflicts or failure audits.</div>'
        : detail.linkedConflicts.map(function (c) {
            return (
              '<div class="item-card">' +
              '<div class="chip-row">' +
              '<span class="pill ' + (c.status === "pending" ? "pill-danger" : "pill-ok") + '">#' + esc(c.conflict_id) + " " + esc(c.status) + "</span>" +
              '<span class="pill">' + esc(c.conflict_type) + "</span>" +
              '<span class="pill">' + esc(c.severity) + "</span>" +
              "</div>" +
              '<div class="memory-snippet">' + esc(c.reason) + "</div>" +
              "</div>"
            );
          }).join("");

      bodyEl.innerHTML =
        '<div class="chip-row">' +
        '<span class="pill pill-accent">' + esc(m.namespace) + "</span>" +
        '<span class="pill">' + esc(m.memory_type) + "</span>" +
        '<span class="pill">Conf: ' + Number(m.confidence).toFixed(3) + "</span>" +
        '<span class="pill">Imp: ' + Number(m.importance).toFixed(2) + "</span>" +
        '<span class="pill pill-ok">Val ×' + esc(m.validated_count) + "</span>" +
        '<span class="pill pill-danger">Inv ×' + esc(m.invalidated_count) + "</span>" +
        "</div>" +
        '<div class="memory-meta-line">ID: ' + esc(m.id) + "</div>" +
        (m.source_uri ? '<div class="memory-meta-line">URI: ' + esc(m.source_uri) + "</div>" : "") +
        '<div class="code-block">' + esc(m.content) + "</div>" +
        '<div><strong>L0/L1 → L2 Provenance Lineage (' + (detail.sourceEventIds || []).length + ')</strong><div class="card-list" style="margin-top:6px;">' + l2Html + "</div></div>" +
        '<div><strong>Linked Conflicts & Failure Audits (' + (detail.linkedConflicts || []).length + ')</strong><div class="card-list" style="margin-top:6px;">' + confHtml + "</div></div>";
    } catch (err) {
      bodyEl.innerHTML = '<div class="status-banner error">' + esc(err && err.message ? err.message : String(err)) + "</div>";
    }
  }

  /* ── Tab 3: Persistent Conflicts Filter, Sleep & Outcomes ── */
  function getConflictsFilter() {
    const raw = safeStorageGet(localStorage, CONFLICTS_FILTER_KEY, "pending");
    return raw === "all" || raw === "pending" || raw === "resolved" ? raw : "pending";
  }

  function syncConflictsFilterSelect() {
    const sel = document.getElementById("conflicts-status-filter");
    if (sel) sel.value = getConflictsFilter();
  }

  function renderConflicts() {
    if (!SNAPSHOT) return;
    const filter = getConflictsFilter();
    syncConflictsFilterSelect();

    const all = SNAPSHOT.conflicts || [];
    const filtered = all.filter(function (c) {
      if (filter === "pending") return c.status === "pending";
      if (filter === "resolved") return c.status === "resolved";
      return true;
    });

    document.getElementById("conflicts-counts-badge").textContent =
      "Pending: " + SNAPSHOT.conflictCounts.pending +
      " · Resolved: " + SNAPSHOT.conflictCounts.resolved +
      " · Showing: " + filtered.length;

    const listEl = document.getElementById("conflicts-list");
    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="fold-meta">No conflicts match filter "' + esc(filter) + '".</div>';
      return;
    }

    listEl.innerHTML = filtered.map(function (c) {
      const actions = c.status === "pending"
        ? '<div class="chip-row">' +
          '<button type="button" class="btn btn-sm btn-ok" data-action="resolve-conflict" data-conflict-id="' + esc(c.conflict_id) + '" data-resolution="keep">Keep Existing</button>' +
          '<button type="button" class="btn btn-sm btn-primary" data-action="resolve-conflict" data-conflict-id="' + esc(c.conflict_id) + '" data-resolution="supersede">Supersede Old</button>' +
          '<button type="button" class="btn btn-sm" data-action="resolve-conflict" data-conflict-id="' + esc(c.conflict_id) + '" data-resolution="merge">Merge</button>' +
          '<button type="button" class="btn btn-sm btn-danger" data-action="resolve-conflict" data-conflict-id="' + esc(c.conflict_id) + '" data-resolution="dismiss">Dismiss</button>' +
          "</div>"
        : '<div class="fold-meta">Resolved via <strong>' + esc(c.resolution_action) + "</strong> by " + esc(c.resolved_by) + " at " + esc(fmtTime(c.resolved_at)) + "</div>";

      return (
        '<div class="item-card">' +
        '<div class="chip-row">' +
        '<span class="pill ' + (c.status === "pending" ? "pill-danger" : "pill-ok") + '">#' + esc(c.conflict_id) + " " + esc(c.status) + "</span>" +
        '<span class="pill pill-accent">' + esc(c.namespace) + "</span>" +
        '<span class="pill">' + esc(c.conflict_type) + "</span>" +
        '<span class="pill pill-warn">' + esc(c.severity) + "</span>" +
        "</div>" +
        '<div><strong>' + esc(c.existing_title || c.existing_memory_id || "Conflict") + "</strong></div>" +
        '<div class="memory-snippet">' + esc(c.reason) + "</div>" +
        actions +
        "</div>"
      );
    }).join("");
  }

  function renderSleepAndOutcomes() {
    if (!SNAPSHOT) return;
    const h = SNAPSHOT.health;
    document.getElementById("sleep-status-line").textContent =
      "Pending episodic logs: " + h.counts.pendingEpisodicLogs +
      " · Next 03:00 AM alarm: " + (h.nextAlarmMs ? fmtTime(h.nextAlarmMs) : "unscheduled") +
      (h.lastConsolidation ? " · Last run #" + h.lastConsolidation.run_id + " (" + h.lastConsolidation.events_count + " events)" : "");

    const eps = SNAPSHOT.recentEpisodicLogs || [];
    document.getElementById("tab3-episodic-list").innerHTML = eps.length === 0
      ? '<div class="fold-meta">No episodic logs recorded yet.</div>'
      : eps.slice(0, 15).map(function (ev) {
          return (
            '<div class="item-card">' +
            '<div class="memory-card-head">' +
            '<div class="chip-row">' +
            '<span class="pill pill-info">episodic:' + esc(ev.log_id) + "</span>" +
            '<span class="pill">' + esc(ev.event_type) + "</span>" +
            '<span class="pill">' + esc(ev.client_id) + "</span>" +
            "</div>" +
            '<div class="chip-row">' +
            '<button type="button" class="btn btn-sm" data-action="cross-filter-l2" data-log-id="' + esc(ev.log_id) + '">Filter Memories</button>' +
            '<button type="button" class="btn btn-sm" data-action="cross-l2-window" data-log-id="' + esc(ev.log_id) + '">L2 Window</button>' +
            "</div>" +
            "</div>" +
            '<div class="memory-snippet">' + esc(ev.payload.slice(0, 260)) + "</div>" +
            "</div>"
          );
        }).join("");

    const decs = SNAPSHOT.recentDecisions || [];
    document.getElementById("tab3-decisions-list").innerHTML = decs.length === 0
      ? '<div class="fold-meta">No active ADRs logged yet.</div>'
      : decs.map(function (d) {
          let evIds = [];
          try { evIds = JSON.parse(d.source_event_ids_json || "[]"); } catch {}
          return (
            '<div class="item-card">' +
            '<div class="chip-row">' +
            '<span class="pill pill-accent">' + esc(d.namespace) + "</span>" +
            '<span class="pill">' + esc(d.decision_id) + "</span>" +
            evIds.map(function (id) {
              return '<button type="button" class="l2-chip" data-action="cross-l2-window" data-log-id="' + esc(id) + '">L2: episodic:' + esc(id) + "</button>";
            }).join("") +
            "</div>" +
            "<strong>" + esc(d.title) + "</strong>" +
            '<div class="memory-snippet">' + esc(d.decision) + "</div>" +
            "</div>"
          );
        }).join("");

    const outs = SNAPSHOT.recentOutcomes || [];
    document.getElementById("tab3-outcomes-list").innerHTML = outs.length === 0
      ? '<div class="fold-meta">No task outcomes recorded yet.</div>'
      : outs.map(function (o) {
          const pill = o.status === "success" ? "pill-ok" : o.status === "failure" ? "pill-danger" : "pill-warn";
          return (
            '<div class="item-card">' +
            '<div class="chip-row">' +
            '<span class="pill ' + pill + '">' + esc(o.status) + "</span>" +
            '<span class="pill pill-accent">' + esc(o.namespace) + "</span>" +
            '<span class="pill">' + esc(o.task_type) + "</span>" +
            '<span class="fold-meta">' + esc(fmtTime(o.created_at)) + "</span>" +
            "</div>" +
            '<div class="memory-snippet">' + esc(o.result_summary) + "</div>" +
            "</div>"
          );
        }).join("");
  }

  /* ── Tab 4: Namespace Reassignment, Mutation Diffs & Jobs ── */
  function syncSelectedToTab4() {
    if (selectedMemoryIds.size > 0) {
      const box = document.getElementById("tab4-memory-ids");
      if (box && !box.value.trim()) {
        box.value = Array.from(selectedMemoryIds).join(", ");
      }
    }
  }

  function parseIdList(raw) {
    return String(raw || "")
      .split(/[\\s,;]+/)
      .map(function (s) { return s.trim(); })
      .filter(Boolean);
  }

  async function runNamespaceReassignment(dryRun) {
    const memoryIds = parseIdList(document.getElementById("tab4-memory-ids").value);
    const sourceEventIds = parseIdList(document.getElementById("tab4-event-ids").value)
      .map(Number)
      .filter(function (n) { return Number.isInteger(n) && n > 0; });
    const decisionIds = parseIdList(document.getElementById("tab4-decision-ids").value);
    const targetNamespace = document.getElementById("tab4-target-ns").value;
    const reindexVectors = document.getElementById("tab4-reindex").checked;
    const updateEdges = document.getElementById("tab4-update-edges").checked;
    const allowProtected = document.getElementById("tab4-allow-protected").checked;

    const out = document.getElementById("tab4-reassign-output");
    out.textContent = dryRun ? "Running Dry-Run preview..." : "Applying atomic namespace reassignment...";
    try {
      const res = await nocCall("reassign_namespace", {
        memoryIds: memoryIds,
        sourceEventIds: sourceEventIds,
        decisionIds: decisionIds,
        targetNamespace: targetNamespace,
        dryRun: dryRun,
        reindexVectors: reindexVectors,
        updateEdges: updateEdges,
        allowProtected: allowProtected
      });
      out.textContent = JSON.stringify(res, null, 2);
      if (!dryRun && res.ok) {
        selectedMemoryIds.clear();
        updateSelectionBadge();
        await refreshDashboard();
        if (Array.isArray(res.warnings) && res.warnings.length > 0) {
          setStatus(res.warnings.join(" | "), "error");
        }
      }
    } catch (err) {
      out.textContent = "Error: " + (err && err.message ? err.message : String(err));
    }
  }

  function renderAuditAndJobs() {
    if (!SNAPSHOT) return;
    const muts = SNAPSHOT.recentMutations || [];
    document.getElementById("tab4-mutations-body").innerHTML = muts.length === 0
      ? '<tr><td colspan="6" class="fold-meta">No mutations recorded yet.</td></tr>'
      : muts.map(function (m) {
          const canRollback = m.rolled_back === 0 && m.operation !== "ROLLBACK";
          return (
            "<tr>" +
            "<td>#" + esc(m.mutation_id) + "</td>" +
            '<td><span class="pill">' + esc(m.operation) + "</span>" + (m.rolled_back ? ' <span class="pill pill-warn">rolled back</span>' : "") + "</td>" +
            '<td><span class="pill pill-accent">' + esc(m.namespace) + "</span>" + (m.old_namespace && m.old_namespace !== m.namespace ? " ← " + esc(m.old_namespace) : "") + "</td>" +
            '<td class="memory-meta-line">' + esc(m.memory_id) + "<br>" + esc(m.new_title || m.old_title || "") + "</td>" +
            "<td>" + esc(m.client_id) + '<br><span class="fold-meta">' + esc(fmtTime(m.created_at)) + "</span></td>" +
            "<td>" + (canRollback ? '<button type="button" class="btn btn-sm btn-danger" data-action="rollback-mutation" data-mutation-id="' + esc(m.mutation_id) + '">Rollback</button>' : "—") + "</td>" +
            "</tr>"
          );
        }).join("");

    const jobs = SNAPSHOT.asyncJobs || [];
    document.getElementById("tab4-jobs-list").innerHTML = jobs.length === 0
      ? '<div class="fold-meta">No maintenance jobs executed yet.</div>'
      : jobs.map(function (j) {
          const pill = j.status === "completed" ? "pill-ok" : j.status === "failed" ? "pill-danger" : "pill-warn";
          return (
            '<div class="item-card">' +
            '<div class="chip-row">' +
            '<span class="pill ' + pill + '">' + esc(j.status) + "</span>" +
            '<span class="pill">' + esc(j.job_type) + "</span>" +
            '<span class="memory-meta-line">' + esc(j.job_id) + "</span>" +
            '<span class="fold-meta">' + esc(fmtTime(j.updated_at)) + "</span>" +
            "</div>" +
            (j.error ? '<div class="status-banner error">' + esc(j.error) + "</div>" : "") +
            (j.result_json ? '<div class="memory-meta-line">' + esc(j.result_json.slice(0, 320)) + "</div>" : "") +
            "</div>"
          );
        }).join("");
  }

  /* ── Native <dialog> closedby="any" Fallback & Return Value Hygiene ── */
  function wireModalDialog() {
    const dialog = document.getElementById("memory-modal");
    if (!dialog) return;
    dialog.addEventListener("close", function () {
      dialog.returnValue = "";
    });
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const outside = function (e) {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", function (e) {
        pressedOutside = outside(e);
      });
      dialog.addEventListener("pointerup", function (e) {
        if (pressedOutside && outside(e)) dialog.close();
      });
    }
  }

  /* ── Event Delegation & Initialization ── */
  function init() {
    wireModalDialog();
    syncConflictsFilterSelect();

    const savedToken = getToken();
    const tokenInput = document.getElementById("bearer-token-input");
    if (savedToken && tokenInput) {
      tokenInput.value = savedToken;
    }

    document.getElementById("btn-theme-toggle").addEventListener("click", toggleColorScheme);

    document.getElementById("btn-unlock").addEventListener("click", function () {
      const val = tokenInput.value.trim();
      if (!val) {
        setStatus("Please paste your MCP_BEARER_TOKEN.", "error");
        return;
      }
      safeStorageSet(sessionStorage, TOKEN_STORAGE_KEY, val);
      refreshDashboard();
    });

    if (tokenInput) {
      tokenInput.addEventListener("keydown", function (ev) {
        if (ev.key === "Enter") {
          ev.preventDefault();
          document.getElementById("btn-unlock").click();
        }
      });
    }

    document.getElementById("btn-lock").addEventListener("click", function () {
      safeStorageRemove(sessionStorage, TOKEN_STORAGE_KEY);
      tokenInput.value = "";
      SNAPSHOT = null;
      document.getElementById("dashboard-main").hidden = true;
      setStatus("Session locked. Token cleared from sessionStorage.", "ok");
    });

    document.getElementById("btn-refresh").addEventListener("click", refreshDashboard);

    document.querySelectorAll(".tab-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        activateTab(btn.dataset.tab);
      });
    });

    document.getElementById("btn-recall-run").addEventListener("click", runLiveRecall);
    document.getElementById("btn-l2-run").addEventListener("click", function () { runL2Drilldown(); });
    document.getElementById("btn-exp-search").addEventListener("click", function () {
      explorerOffset = 0;
      loadExplorerMemories();
    });
    document.getElementById("btn-exp-reset").addEventListener("click", function () {
      document.getElementById("exp-query").value = "";
      document.getElementById("exp-namespace").value = "all";
      document.getElementById("exp-type").value = "";
      document.getElementById("exp-source-event-id").value = "";
      document.getElementById("exp-l2-provenance").value = "all";
      document.getElementById("exp-epistemic").value = "all";
      document.getElementById("exp-sort").value = "updated_desc";
      document.getElementById("exp-retired").checked = false;
      explorerOffset = 0;
      loadExplorerMemories();
    });
    document.getElementById("btn-exp-prev").addEventListener("click", function () {
      explorerOffset = Math.max(0, explorerOffset - EXPLORER_LIMIT);
      loadExplorerMemories();
    });
    document.getElementById("btn-exp-next").addEventListener("click", function () {
      explorerOffset += EXPLORER_LIMIT;
      loadExplorerMemories();
    });
    document.getElementById("btn-send-selected-tab4").addEventListener("click", function () {
      document.getElementById("tab4-memory-ids").value = Array.from(selectedMemoryIds).join(", ");
      activateTab("audit");
    });

    document.getElementById("conflicts-status-filter").addEventListener("change", function (e) {
      safeStorageSet(localStorage, CONFLICTS_FILTER_KEY, e.target.value);
      renderConflicts();
    });

    document.getElementById("btn-run-consolidation").addEventListener("click", async function () {
      await nocCall("consolidate", {});
      await refreshDashboard();
      setStatus("Consolidation cycle completed.", "ok");
    });

    document.getElementById("btn-run-audit-conflicts").addEventListener("click", async function () {
      const res = await nocCall("audit_conflicts", { hours: 24, limit: 10 });
      await refreshDashboard();
      setStatus("Contradiction audit complete (" + (res.conflictsDetected || 0) + " detected).", "ok");
    });

    document.getElementById("btn-purge-episodic").addEventListener("click", async function () {
      if (!confirm("Purge consolidated episodic logs older than 72 hours?")) return;
      const res = await nocCall("purge_episodic", { olderThanHours: 72, onlyConsolidated: true, limit: 500 });
      await refreshDashboard();
      setStatus("Purged " + (res.deletedCount || 0) + " consolidated episodic log(s).", "ok");
    });

    document.getElementById("btn-record-outcome").addEventListener("click", async function () {
      const taskType = document.getElementById("outcome-task-type").value.trim() || "ops";
      const status = document.getElementById("outcome-status").value;
      const namespace = document.getElementById("outcome-ns").value;
      const query = document.getElementById("outcome-query").value.trim() || "Dashboard operator outcome";
      const summary = document.getElementById("outcome-summary").value.trim();
      if (!summary) return;
      await nocCall("record_outcome", {
        sessionId: "dashboard-" + Date.now(),
        namespace: namespace,
        taskType: taskType,
        query: query,
        status: status,
        resultSummary: summary
      });
      document.getElementById("outcome-summary").value = "";
      await refreshDashboard();
      setStatus("Outcome recorded.", "ok");
    });

    document.getElementById("btn-tab4-dryrun").addEventListener("click", function () { runNamespaceReassignment(true); });
    document.getElementById("btn-tab4-apply").addEventListener("click", function () {
      if (!confirm("Apply namespace reassignment atomically across SQLite, FTS5, and Vectorize?")) return;
      runNamespaceReassignment(false);
    });

    document.getElementById("btn-job-reindex").addEventListener("click", async function () {
      const res = await nocCall("enqueue_job", { jobType: "reindex_memories", payload: { rebuildFts: true, limit: 200 } });
      await refreshDashboard();
      setStatus("Reindex job " + res.jobId + " (" + res.mode + "): " + res.status, "ok");
    });

    document.getElementById("btn-modal-validate-confirm").addEventListener("click", async function () {
      if (!currentModalMemoryId) return;
      await nocCall("validate", { memoryId: currentModalMemoryId, verdict: "confirmed", notes: "Confirmed via dashboard" });
      await openMemoryModal(currentModalMemoryId);
      await loadExplorerMemories();
    });
    document.getElementById("btn-modal-validate-weaken").addEventListener("click", async function () {
      if (!currentModalMemoryId) return;
      await nocCall("validate", { memoryId: currentModalMemoryId, verdict: "weakened", notes: "Weakened via dashboard" });
      await openMemoryModal(currentModalMemoryId);
      await loadExplorerMemories();
    });
    document.getElementById("btn-modal-validate-invalid").addEventListener("click", async function () {
      if (!currentModalMemoryId) return;
      await nocCall("validate", { memoryId: currentModalMemoryId, verdict: "invalid", notes: "Invalidated via dashboard" });
      await openMemoryModal(currentModalMemoryId);
      await loadExplorerMemories();
    });
    document.getElementById("btn-modal-move-ns").addEventListener("click", async function () {
      if (!currentModalMemoryId) return;
      const target = document.getElementById("modal-move-ns").value;
      await nocCall("reassign_namespace", {
        memoryIds: [currentModalMemoryId],
        targetNamespace: target,
        dryRun: false,
        reindexVectors: true,
        updateEdges: true
      });
      await openMemoryModal(currentModalMemoryId);
      await refreshDashboard();
      setStatus("Moved memory to namespace '" + target + "'.", "ok");
    });
    document.getElementById("btn-modal-audit-memory").addEventListener("click", async function () {
      if (!currentModalMemoryId) return;
      const res = await nocCall("audit_conflicts", { memoryId: currentModalMemoryId });
      await openMemoryModal(currentModalMemoryId);
      await refreshDashboard();
      setStatus("Targeted audit finished (" + (res.conflictsDetected || 0) + " detected).", "ok");
    });
    document.getElementById("btn-modal-retire").addEventListener("click", async function () {
      if (!currentModalMemoryId) return;
      if (!confirm("Soft-retire this memory? (Reversible via Tab 4 rollback)")) return;
      await nocCall("forget", { memoryId: currentModalMemoryId, mode: "soft_retire", reason: "Retired via dashboard" });
      document.getElementById("memory-modal").close();
      await refreshDashboard();
    });

    /* KG Canvas click detection */
    const canvas = document.getElementById("kg-canvas");
    if (canvas) {
      canvas.addEventListener("click", function (ev) {
        const rect = canvas.getBoundingClientRect();
        const x = ev.clientX - rect.left;
        const y = ev.clientY - rect.top;
        for (const p of kgNodePositions) {
          const dx = x - p.x;
          const dy = y - p.y;
          if (dx * dx + dy * dy <= (p.r + 6) * (p.r + 6)) {
            inspectKgNode(p.node);
            return;
          }
        }
      });
    }

    /* Delegated click handler */
    document.addEventListener("click", async function (ev) {
      const target = ev.target.closest("[data-action]");
      if (!target) return;
      const action = target.dataset.action;

      if (action === "toggle-surfaces-fold") {
        surfacesExpanded = !surfacesExpanded;
        renderClientSurfacesFold();
      } else if (action === "toggle-databases-fold") {
        databasesExpanded = !databasesExpanded;
        renderStorageEnginesFold();
      } else if (action === "toggle-hidden-clients") {
        showHiddenClients = !showHiddenClients;
        renderClientSurfacesFold();
      } else if (action === "toggle-hide-client") {
        const cid = target.dataset.clientId;
        const set = getHiddenClients();
        if (set.has(cid)) set.delete(cid); else set.add(cid);
        saveHiddenClients(set);
        renderClientSurfacesFold();
      } else if (action === "filter-type") {
        document.getElementById("exp-type").value = target.dataset.memoryType || "";
        explorerOffset = 0;
        loadExplorerMemories();
      } else if (action === "filter-ns") {
        document.getElementById("exp-namespace").value = target.dataset.namespace || "all";
        explorerOffset = 0;
        loadExplorerMemories();
      } else if (action === "filter-by-l2") {
        document.getElementById("exp-source-event-id").value = target.dataset.logId || "";
        explorerOffset = 0;
        loadExplorerMemories();
      } else if (action === "l2-window") {
        const logId = Number(target.dataset.logId);
        if (logId > 0) runL2Drilldown({ mode: "window", logId: logId, windowRadius: 5 });
      } else if (action === "modal-l2-window") {
        const logId = Number(target.dataset.logId);
        document.getElementById("memory-modal").close();
        activateTab("explorer");
        if (logId > 0) runL2Drilldown({ mode: "window", logId: logId, windowRadius: 5 });
      } else if (action === "cross-filter-l2") {
        activateTab("explorer");
        document.getElementById("exp-source-event-id").value = target.dataset.logId || "";
        explorerOffset = 0;
        loadExplorerMemories();
      } else if (action === "cross-l2-window") {
        const logId = Number(target.dataset.logId);
        activateTab("explorer");
        if (logId > 0) runL2Drilldown({ mode: "window", logId: logId, windowRadius: 5 });
      } else if (action === "inspect-memory") {
        openMemoryModal(target.dataset.memoryId);
      } else if (action === "resolve-conflict") {
        const conflictId = Number(target.dataset.conflictId);
        const resolution = target.dataset.resolution;
        if (!confirm("Resolve conflict #" + conflictId + " with action '" + resolution + "'?")) return;
        await nocCall("resolve_conflict", { conflictId: conflictId, action: resolution });
        await refreshDashboard();
        setStatus("Conflict #" + conflictId + " resolved (" + resolution + ").", "ok");
      } else if (action === "rollback-mutation") {
        const mutationId = Number(target.dataset.mutationId);
        if (!confirm("Rollback mutation #" + mutationId + " (strict LIFO)?")) return;
        await nocCall("rollback", { mutationId: mutationId });
        await refreshDashboard();
        setStatus("Mutation #" + mutationId + " rolled back.", "ok");
      }
    });

    document.addEventListener("change", function (ev) {
      const target = ev.target.closest('input[data-action="select-memory"]');
      if (!target) return;
      const id = target.dataset.memoryId;
      if (target.checked) selectedMemoryIds.add(id);
      else selectedMemoryIds.delete(id);
      updateSelectionBadge();
    });

    if (savedToken) {
      refreshDashboard();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
`;
