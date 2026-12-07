/**
 * Lemon Ledger v0.2 Cognitive Dashboard Module.
 * Self-contained 4-tab visual control plane with WAF-safe /mcp?ui=1 & /mcp?noc=<action> routing.
 */

export {
  DASHBOARD_CSP,
  handleDashboardActionRequest,
  handleDashboardUiRequest,
  handleFaviconRequest
} from "./routes";
export { FAVICON_SVG, renderDashboardHtml } from "./template";
