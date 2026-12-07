/**
 * System-aware Swiss Light & Dark Mode CSS for Lemon Ledger v0.2 Cognitive Dashboard.
 * Uses light-dark() tokens synced to <meta name="color-scheme">, with @supports fallback
 * and zero hardcoded dark card/hover backgrounds.
 */

export const DASHBOARD_STYLES = `
:root {
  color-scheme: light dark;

  --bg: light-dark(#f8f8f6, #0d1117);
  --surface: light-dark(#ffffff, #151b23);
  --surface-subtle: light-dark(#f2f3ef, #1c2430);
  --surface-hover: light-dark(#eaece6, #242e3d);
  --border: light-dark(#d8dce2, #2b3545);
  --border-strong: light-dark(#b9c1cc, #3d4b61);
  --text: light-dark(#111827, #e6edf3);
  --text-muted: light-dark(#4b5563, #8b949e);
  --text-faint: light-dark(#6b7280, #6e7681);

  --accent: light-dark(#b45309, #f5c518);
  --accent-bg: light-dark(#fef3c7, #332907);
  --accent-border: light-dark(#f59e0b, #a17e0d);
  --accent-text: light-dark(#78350f, #fde047);

  --ok: light-dark(#15803d, #3fb950);
  --ok-bg: light-dark(#dcfce7, #0e2e19);
  --warn: light-dark(#b45309, #d29922);
  --warn-bg: light-dark(#fef3c7, #332406);
  --danger: light-dark(#b91c1c, #f85149);
  --danger-bg: light-dark(#fee2e2, #381214);
  --info: light-dark(#1d4ed8, #58a6ff);
  --info-bg: light-dark(#dbeafe, #10243d);

  --kg-bg: light-dark(#f4f5f2, #0f151e);
  --kg-edge: light-dark(#9ca3af, #3b475a);
  --kg-node-stroke: light-dark(#ffffff, #0d1117);
  --kg-label: light-dark(#1f2937, #d0d7de);

  --radius: 8px;
  --radius-sm: 5px;
  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

:root:has(> head > meta[name="color-scheme"][content="dark"]) {
  color-scheme: dark;
}

:root:has(> head > meta[name="color-scheme"][content="light"]) {
  color-scheme: light;
}

/* Fallback for browsers without light-dark() */
@supports not (color: light-dark(black, white)) {
  :root {
    --bg: #f8f8f6;
    --surface: #ffffff;
    --surface-subtle: #f2f3ef;
    --surface-hover: #eaece6;
    --border: #d8dce2;
    --border-strong: #b9c1cc;
    --text: #111827;
    --text-muted: #4b5563;
    --text-faint: #6b7280;
    --accent: #b45309;
    --accent-bg: #fef3c7;
    --accent-border: #f59e0b;
    --accent-text: #78350f;
    --ok: #15803d;
    --ok-bg: #dcfce7;
    --warn: #b45309;
    --warn-bg: #fef3c7;
    --danger: #b91c1c;
    --danger-bg: #fee2e2;
    --info: #1d4ed8;
    --info-bg: #dbeafe;
    --kg-bg: #f4f5f2;
    --kg-edge: #9ca3af;
    --kg-node-stroke: #ffffff;
    --kg-label: #1f2937;
  }

  @media (prefers-color-scheme: dark) {
    :root:not(:has(> head > meta[name="color-scheme"][content="light"])) {
      --bg: #0d1117;
      --surface: #151b23;
      --surface-subtle: #1c2430;
      --surface-hover: #242e3d;
      --border: #2b3545;
      --border-strong: #3d4b61;
      --text: #e6edf3;
      --text-muted: #8b949e;
      --text-faint: #6e7681;
      --accent: #f5c518;
      --accent-bg: #332907;
      --accent-border: #a17e0d;
      --accent-text: #fde047;
      --ok: #3fb950;
      --ok-bg: #0e2e19;
      --warn: #d29922;
      --warn-bg: #332406;
      --danger: #f85149;
      --danger-bg: #381214;
      --info: #58a6ff;
      --info-bg: #10243d;
      --kg-bg: #0f151e;
      --kg-edge: #3b475a;
      --kg-node-stroke: #0d1117;
      --kg-label: #d0d7de;
    }
  }

  :root:has(> head > meta[name="color-scheme"][content="dark"]) {
    --bg: #0d1117;
    --surface: #151b23;
    --surface-subtle: #1c2430;
    --surface-hover: #242e3d;
    --border: #2b3545;
    --border-strong: #3d4b61;
    --text: #e6edf3;
    --text-muted: #8b949e;
    --text-faint: #6e7681;
    --accent: #f5c518;
    --accent-bg: #332907;
    --accent-border: #a17e0d;
    --accent-text: #fde047;
    --ok: #3fb950;
    --ok-bg: #0e2e19;
    --warn: #d29922;
    --warn-bg: #332406;
    --danger: #f85149;
    --danger-bg: #381214;
    --info: #58a6ff;
    --info-bg: #10243d;
    --kg-bg: #0f151e;
    --kg-edge: #3b475a;
    --kg-node-stroke: #0d1117;
    --kg-label: #d0d7de;
  }
}

/* Theme toggle icon branching without JS-only classes */
.theme-toggle .icon-to-light { display: none; }
.theme-toggle .icon-to-dark { display: inline-flex; }

@media (prefers-color-scheme: dark) {
  :root:not(:has(> head > meta[name="color-scheme"][content="light"])) .theme-toggle .icon-to-light {
    display: inline-flex;
  }
  :root:not(:has(> head > meta[name="color-scheme"][content="light"])) .theme-toggle .icon-to-dark {
    display: none;
  }
}

:root:has(> head > meta[name="color-scheme"][content="dark"]) .theme-toggle .icon-to-light {
  display: inline-flex;
}
:root:has(> head > meta[name="color-scheme"][content="dark"]) .theme-toggle .icon-to-dark {
  display: none;
}

*, *::before, *::after { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.shell {
  max-width: 1360px;
  margin: 0 auto;
  padding: 16px 20px 48px;
}

header.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  margin-bottom: 14px;
}

.brand-group {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.brand-title {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  color: var(--text-muted);
  white-space: nowrap;
}

.pill-accent { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent-text); }
.pill-ok { background: var(--ok-bg); border-color: var(--ok); color: var(--ok); }
.pill-warn { background: var(--warn-bg); border-color: var(--warn); color: var(--warn); }
.pill-danger { background: var(--danger-bg); border-color: var(--danger); color: var(--danger); }
.pill-info { background: var(--info-bg); border-color: var(--info); color: var(--info); }

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.auth-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 12px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  margin-bottom: 14px;
}

.auth-bar input[type="password"] {
  flex: 1 1 260px;
  max-width: 420px;
}

button, input, select, textarea {
  font: inherit;
  color: var(--text);
}

input[type="text"],
input[type="password"],
input[type="number"],
input[type="search"],
select,
textarea {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 6px 10px;
  min-height: 32px;
}

input:focus, select:focus, textarea:focus, button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  min-height: 32px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: background 120ms ease, border-color 120ms ease;
}

.btn:hover { background: var(--surface-hover); border-color: var(--border-strong); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-primary { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent-text); }
.btn-danger { background: var(--danger-bg); border-color: var(--danger); color: var(--danger); }
.btn-ok { background: var(--ok-bg); border-color: var(--ok); color: var(--ok); }
.btn-sm { padding: 3px 8px; min-height: 26px; font-size: 11.5px; }

.tabs-nav {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  border-bottom: 1px solid var(--border);
  padding-bottom: 10px;
}

.tab-btn {
  padding: 7px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-muted);
  font-weight: 600;
  font-size: 13px;
  cursor: pointer;
}

.tab-btn:hover { background: var(--surface-hover); color: var(--text); }
.tab-btn[aria-selected="true"] {
  background: var(--surface);
  border-color: var(--border-strong);
  color: var(--text);
  box-shadow: inset 0 -2px 0 var(--accent);
}

.tab-panel { display: none; }
.tab-panel.active { display: block; }

.grid-kpi {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}

.kpi-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px 14px;
}

.kpi-label { font-size: 11.5px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; }
.kpi-value { font-size: 24px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.kpi-sub { font-size: 11.5px; color: var(--text-faint); margin-top: 2px; }

.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
  gap: 14px;
  margin-bottom: 14px;
}

.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px 16px;
  margin-bottom: 14px;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}

.panel-title {
  margin: 0;
  font-size: 14.5px;
  font-weight: 700;
  display: flex;
  align-items: center;
  gap: 8px;
}

.fold-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.fold-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.fold-row:hover { background: var(--surface-hover); }
.fold-row.folded-hidden { display: none; }

.fold-meta { font-size: 12px; color: var(--text-muted); }

.type-stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 8px;
  margin-bottom: 12px;
}

.type-stat-card {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  cursor: pointer;
  text-align: left;
  transition: background 120ms ease, border-color 120ms ease;
}

.type-stat-card:hover {
  background: var(--surface-hover);
  border-color: var(--border-strong);
}

.filters-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
}

.memory-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(330px, 1fr));
  gap: 10px;
}

.memory-card {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  transition: background 120ms ease, border-color 120ms ease;
}

.memory-card:hover {
  background: var(--surface-hover);
  border-color: var(--border-strong);
}

.memory-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.memory-card-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 700;
  overflow-wrap: anywhere;
}

.memory-meta-line {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-faint);
  overflow-wrap: anywhere;
  word-break: break-word;
  line-height: 1.35;
}

.memory-snippet {
  font-size: 12.5px;
  color: var(--text-muted);
  overflow-wrap: anywhere;
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  align-items: center;
}

.l2-chip {
  font-family: var(--font-mono);
  font-size: 11px;
  padding: 2px 7px;
  border-radius: 4px;
  border: 1px solid var(--info);
  background: var(--info-bg);
  color: var(--info);
  cursor: pointer;
}

.l2-chip:hover { filter: brightness(1.06); }

table.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

table.data-table th,
table.data-table td {
  text-align: left;
  padding: 7px 9px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}

table.data-table th {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  background: var(--surface-subtle);
}

.table-scroll { overflow-x: auto; }

.kg-wrap {
  position: relative;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--kg-bg);
  overflow: hidden;
}

#kg-canvas {
  display: block;
  width: 100%;
  height: 300px;
  cursor: pointer;
}

.code-block {
  font-family: var(--font-mono);
  font-size: 11.5px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 10px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 320px;
  overflow-y: auto;
}

.status-banner {
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  font-size: 12.5px;
  margin-bottom: 10px;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
}

.status-banner.error { background: var(--danger-bg); border-color: var(--danger); color: var(--danger); }
.status-banner.ok { background: var(--ok-bg); border-color: var(--ok); color: var(--ok); }

/* Native Modal <dialog> with scroll-chaining prevention */
dialog#memory-modal {
  padding: 0;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  width: min(860px, 94vw);
  max-height: 88vh;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.35);
}

dialog#memory-modal[open] {
  display: flex;
  flex-direction: column;
}

dialog#memory-modal:modal {
  overscroll-behavior: contain;
}

dialog#memory-modal::backdrop {
  background: rgba(0, 0, 0, 0.55);
  overflow: hidden;
  overscroll-behavior: contain;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
}

.modal-header h1 {
  margin: 0;
  font-size: 16px;
  overflow-wrap: anywhere;
}

.modal-body {
  padding: 14px 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.card-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.item-card {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pagination-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 12px;
  flex-wrap: wrap;
}
`;
