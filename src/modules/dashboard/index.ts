/**
 * Lemon Ledger v0.2 Cognitive Dashboard Module.
 * Self-contained 4-tab visual control plane with WAF-safe /mcp?ui=1 & /mcp?noc=<action> routing.
 */

export {
  DASHBOARD_CSP,
  LEDGER_SESSION_COOKIE_NAME,
  handleDashboardActionRequest,
  handleDashboardLoginRequest,
  handleDashboardLogoutRequest,
  handleDashboardUiRequest,
  handleFaviconRequest
} from "./routes";
export { FAVICON_SVG, renderDashboardHtml, renderLoginGateHtml } from "./template";
