/**
 * HTTP route handlers for the Lemon Ledger v0.2 Cognitive Dashboard module.
 * - GET /dashboard and GET /mcp?ui=1 -> self-contained 4-tab HTML shell
 * - GET /favicon.ico -> 200 OK inline SVG icon
 * - POST /mcp?noc=<action> -> WAF-safe Bearer-authenticated AJAX multiplexer
 */

import { loadLedgerConfig, resolveClientId } from "../../config";
import {
  createSignedToken,
  extractClientRateLimitKey,
  isAuthRateLimited,
  normalizeSecretToken,
  recordAuthFailure,
  resolveOAuthSigningSecrets,
  timingSafeStringEqual,
  verifySignedToken
} from "../oauth";
import type {
  AsyncJobType,
  ConflictAction,
  Env,
  EpisodicEventType,
  EventLogQueryMode,
  LedgerServiceContract,
  OutcomeStatus,
  ReindexMemoriesParams,
  ReplaceTextAcrossLayersParams,
  ValidationVerdict
} from "../../types";
import { LEDGER_VERSION } from "../../version";
import { FAVICON_SVG, renderDashboardHtml, renderLoginGateHtml } from "./template";

const MAX_DASHBOARD_ACTION_BYTES = 2 * 1024 * 1024;
export const LEDGER_SESSION_COOKIE_NAME = "ll_sess";
const LEDGER_SESSION_PREFIX = "lsess";
const LEDGER_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const AUTH_RATE_LIMIT_MAX_FAILURES = 15;
const AUTH_RATE_LIMIT_WINDOW_SECONDS = 600;

export const DASHBOARD_CSP =
  "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function getCookieValue(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie") || request.headers.get("Cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function buildSessionCookie(token: string, isHttps: boolean): string {
  const parts = [
    `${LEDGER_SESSION_COOKIE_NAME}=${token}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${LEDGER_SESSION_TTL_SECONDS}`
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function buildClearSessionCookie(isHttps: boolean): string {
  const parts = [
    `${LEDGER_SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    "Max-Age=0"
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function isSameOriginRequest(request: Request, expectedOrigin: string): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return origin.trim() === expectedOrigin;
}

async function verifyDashboardCookie(request: Request, env: Env): Promise<boolean> {
  const expectedPsk = normalizeSecretToken(env.MCP_BEARER_TOKEN);
  if (!expectedPsk) return false;
  const { verificationSecrets } = resolveOAuthSigningSecrets(
    env.OAUTH_HMAC_SECRET,
    env.MCP_BEARER_TOKEN
  );
  const rawCookie = getCookieValue(request, LEDGER_SESSION_COOKIE_NAME);
  if (!rawCookie || verificationSecrets.length === 0) return false;
  const decoded = await verifySignedToken<{ typ?: string; exp?: number; jti?: string }>(
    rawCookie,
    LEDGER_SESSION_PREFIX,
    verificationSecrets
  );
  return decoded !== null;
}

function withDashboardHeaders(response: Response, csp: string = DASHBOARD_CSP): Response {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy", csp);
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function toOptInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

function toOptNumber(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function handleFaviconRequest(): Response {
  return withDashboardHeaders(
    new Response(FAVICON_SVG, {
      status: 200,
      headers: {
        "Content-Type": "image/svg+xml; charset=utf-8",
        "Cache-Control": "public, max-age=86400"
      }
    }),
    "default-src 'none'"
  );
}

export async function handleDashboardUiRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") {
    return withDashboardHeaders(
      Response.json(
        { ok: false, error: "Method not allowed." },
        { status: 405, headers: { Allow: "GET" } }
      ),
      "default-src 'none'"
    );
  }
  const url = new URL(request.url);
  const isHttps = url.protocol === "https:";

  if (url.searchParams.has("logout") || url.searchParams.has("reset")) {
    return withDashboardHeaders(
      new Response(renderLoginGateHtml(), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Set-Cookie": buildClearSessionCookie(isHttps)
        }
      }),
      DASHBOARD_CSP
    );
  }

  let authenticated = await verifyDashboardCookie(request, env);
  if (!authenticated) {
    const expectedPsk = normalizeSecretToken(env.MCP_BEARER_TOKEN);
    const providedBearer = normalizeSecretToken(request.headers.get("Authorization"));
    if (
      expectedPsk &&
      providedBearer &&
      (await timingSafeStringEqual(providedBearer, expectedPsk))
    ) {
      authenticated = true;
    }
  }

  if (!authenticated) {
    return withDashboardHeaders(
      new Response(renderLoginGateHtml(), {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store"
        }
      }),
      DASHBOARD_CSP
    );
  }

  const config = loadLedgerConfig(env);
  const html = renderDashboardHtml({
    ledgerName: config.ledgerName,
    version: LEDGER_VERSION,
    instanceId: config.instanceId
  });
  return withDashboardHeaders(
    new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store"
      }
    }),
    DASHBOARD_CSP
  );
}

export async function handleDashboardLoginRequest(
  request: Request,
  env: Env,
  options: { wafSafeStatus?: boolean } = {}
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { ok: false, error: "Method not allowed." },
      { status: 405, headers: { Allow: "POST" } }
    );
  }
  const url = new URL(request.url);
  if (!isSameOriginRequest(request, url.origin)) {
    return Response.json({ ok: false, error: "Cross-origin request blocked." }, { status: 403 });
  }
  const expectedPsk = normalizeSecretToken(env.MCP_BEARER_TOKEN);
  if (!expectedPsk) {
    return Response.json(
      { ok: false, error: "Server authentication is not configured." },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
  const clientKey = extractClientRateLimitKey(request);
  if (await isAuthRateLimited(clientKey, AUTH_RATE_LIMIT_MAX_FAILURES, env.LEDGER_CACHE)) {
    return Response.json(
      { ok: false, authError: true, error: "Too many failed sign-in attempts. Retry later." },
      { status: 429, headers: { "Cache-Control": "no-store" } }
    );
  }
  const rawBuf = await request.arrayBuffer();
  if (rawBuf.byteLength > 8192) {
    return Response.json({ ok: false, error: "Request payload too large." }, { status: 413 });
  }
  let body: Record<string, unknown> = {};
  const rawText = new TextDecoder().decode(rawBuf).trim();
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      return Response.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
    }
  }
  const providedKey = normalizeSecretToken(
    (typeof body.key === "string" ? body.key : "") ||
      (typeof body.token === "string" ? body.token : "") ||
      request.headers.get("Authorization")
  );
  if (!providedKey || !(await timingSafeStringEqual(providedKey, expectedPsk))) {
    await recordAuthFailure(clientKey, AUTH_RATE_LIMIT_WINDOW_SECONDS, env.LEDGER_CACHE);
    return Response.json(
      { ok: false, authError: true, error: "Invalid key." },
      { status: options.wafSafeStatus ? 200 : 401, headers: { "Cache-Control": "no-store" } }
    );
  }
  const { signingSecret } = resolveOAuthSigningSecrets(
    env.OAUTH_HMAC_SECRET,
    env.MCP_BEARER_TOKEN
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const sessionToken = await createSignedToken(
    LEDGER_SESSION_PREFIX,
    { iat: nowSec, exp: nowSec + LEDGER_SESSION_TTL_SECONDS },
    signingSecret
  );
  return Response.json(
    { ok: true },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "Set-Cookie": buildSessionCookie(sessionToken, url.protocol === "https:")
      }
    }
  );
}

export function handleDashboardLogoutRequest(request: Request): Response {
  if (request.method !== "POST") {
    return Response.json(
      { ok: false, error: "Method not allowed." },
      { status: 405, headers: { Allow: "POST" } }
    );
  }
  const url = new URL(request.url);
  if (!isSameOriginRequest(request, url.origin)) {
    return Response.json({ ok: false, error: "Cross-origin request blocked." }, { status: 403 });
  }
  return Response.json(
    { ok: true },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
        "Set-Cookie": buildClearSessionCookie(url.protocol === "https:")
      }
    }
  );
}

export async function handleDashboardActionRequest(
  request: Request,
  env: Env,
  stub: LedgerServiceContract,
  authorizeBearer: (request: Request, env: Env) => Promise<Response | null>,
  action: string
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json(
      { ok: false, error: "Method not allowed." },
      { status: 405, headers: { Allow: "POST" } }
    );
  }

  if (action === "auth_login") {
    return handleDashboardLoginRequest(request, env, { wafSafeStatus: true });
  }
  if (action === "auth_logout") {
    return handleDashboardLogoutRequest(request);
  }

  const url = new URL(request.url);
  const rawCookie = getCookieValue(request, LEDGER_SESSION_COOKIE_NAME);
  let cookieAuthed = false;
  if (rawCookie) {
    if (!isSameOriginRequest(request, url.origin)) {
      return Response.json(
        { ok: false, error: "Cross-origin cookie request blocked." },
        { status: 403 }
      );
    }
    cookieAuthed = await verifyDashboardCookie(request, env);
  }

  if (!cookieAuthed) {
    const authFailure = await authorizeBearer(request, env);
    if (authFailure) {
      // Preserve fail-closed 503 (unconfigured) and 429 (KV rate-limited);
      // return WAF-safe HTTP 200 { ok: false, authError: true } on invalid/missing token.
      if (authFailure.status === 503 || authFailure.status === 429) {
        return authFailure;
      }
      return Response.json(
        {
          ok: false,
          authError: true,
          error: "Unauthorized: valid session or MCP_BEARER_TOKEN required."
        },
        { status: 200 }
      );
    }
  }

  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_DASHBOARD_ACTION_BYTES) {
    return Response.json({ ok: false, error: "Request payload too large." }, { status: 413 });
  }

  const rawBuf = await request.arrayBuffer();
  if (rawBuf.byteLength > MAX_DASHBOARD_ACTION_BYTES) {
    return Response.json({ ok: false, error: "Request payload too large." }, { status: 413 });
  }

  let body: Record<string, unknown> = {};
  const rawText = new TextDecoder().decode(rawBuf).trim();
  if (rawText.length > 0) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      } else {
        return Response.json({ ok: false, error: "JSON body must be an object." }, { status: 400 });
      }
    } catch {
      return Response.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
    }
  }

  const clientId = resolveClientId(
    typeof body.clientId === "string" ? body.clientId : undefined,
    request.headers.get("X-Ledger-Client-Id"),
    "dashboard-operator"
  );

  try {
    switch (action) {
      case "dashboard": {
        const snapshot = await stub.getDashboardSnapshot();
        return Response.json({ ok: true, snapshot }, { status: 200 });
      }

      case "ledger_health": {
        const health = await stub.getLedgerHealth();
        return Response.json({ ok: true, health }, { status: 200 });
      }

      case "recall": {
        const query = typeof body.query === "string" ? body.query.trim() : "";
        if (!query) {
          return Response.json({ ok: false, error: "query is required." }, { status: 400 });
        }
        const result = await stub.hybridRecall({
          query,
          namespace: typeof body.namespace === "string" ? body.namespace : undefined,
          tokenBudget: toOptInt(body.tokenBudget),
          halfLifeDays: toOptNumber(body.halfLifeDays),
          topK: toOptInt(body.topK),
          explain: body.explain === true,
          maxHops: toOptInt(body.maxHops),
          packingOrder:
            body.packingOrder === "descending" || body.packingOrder === "u_shaped"
              ? body.packingOrder
              : undefined,
          minConfidence: toOptNumber(body.minConfidence),
          readOnly: body.readOnly !== false
        });
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "get_memory": {
        const memoryId = typeof body.memoryId === "string" ? body.memoryId.trim() : "";
        if (!memoryId) {
          return Response.json({ ok: false, error: "memoryId is required." }, { status: 400 });
        }
        const detail = await stub.getMemoryDetail(memoryId);
        return Response.json({ ok: true, detail }, { status: 200 });
      }

      case "search_memories": {
        const hasSourceEvents =
          body.hasSourceEvents === "with_l2" || body.hasSourceEvents === "without_l2"
            ? body.hasSourceEvents
            : "all";
        const validationState =
          body.validationState === "validated" ||
          body.validationState === "invalidated" ||
          body.validationState === "unvalidated" ||
          body.validationState === "failure_flagged"
            ? body.validationState
            : "all";
        const result = await stub.searchMemoriesPaginated({
          query: typeof body.query === "string" ? body.query : undefined,
          namespace: typeof body.namespace === "string" ? body.namespace : undefined,
          memoryType: typeof body.memoryType === "string" ? body.memoryType : undefined,
          idPrefix: typeof body.idPrefix === "string" ? body.idPrefix : undefined,
          sourceUriContains:
            typeof body.sourceUriContains === "string" ? body.sourceUriContains : undefined,
          sourceEventId: toOptInt(body.sourceEventId),
          hasSourceEvents,
          validationState,
          includeRetired: body.includeRetired === true,
          sortBy: typeof body.sortBy === "string" ? body.sortBy : undefined,
          offset: toOptInt(body.offset) ?? 0,
          limit: toOptInt(body.limit) ?? 24
        });
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "search_graph": {
        const entities = Array.isArray(body.entities)
          ? body.entities.map((e) => String(e).trim()).filter(Boolean)
          : undefined;
        const result = await stub.searchGraph({
          entities,
          relation: typeof body.relation === "string" ? body.relation : undefined,
          namespace: typeof body.namespace === "string" ? body.namespace : undefined,
          maxHops: toOptInt(body.maxHops),
          limit: toOptInt(body.limit)
        });
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "query_event_log": {
        const modeRaw = typeof body.mode === "string" ? body.mode.trim() : "describe";
        const mode: EventLogQueryMode =
          modeRaw === "search" || modeRaw === "window" || modeRaw === "sql" ? modeRaw : "describe";
        const result = await stub.queryEventLog({
          mode,
          query: typeof body.query === "string" ? body.query : undefined,
          logId: toOptInt(body.logId),
          windowRadius: toOptInt(body.windowRadius),
          sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
          clientId: typeof body.clientId === "string" ? body.clientId : undefined,
          eventType:
            typeof body.eventType === "string" ? (body.eventType as EpisodicEventType) : undefined,
          sql: typeof body.sql === "string" ? body.sql : undefined,
          limit: toOptInt(body.limit)
        });
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "validate": {
        const memoryId = typeof body.memoryId === "string" ? body.memoryId.trim() : "";
        const verdict = body.verdict as ValidationVerdict;
        if (
          !memoryId ||
          (verdict !== "confirmed" && verdict !== "weakened" && verdict !== "invalid")
        ) {
          return Response.json(
            { ok: false, error: "memoryId and valid verdict (confirmed|weakened|invalid) are required." },
            { status: 400 }
          );
        }
        const result = await stub.validateMemory({
          memoryId,
          verdict,
          evidenceUri: typeof body.evidenceUri === "string" ? body.evidenceUri : undefined,
          notes: typeof body.notes === "string" ? body.notes : undefined,
          autoRetireOnInvalid: body.autoRetireOnInvalid === true,
          clientId
        });
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "forget": {
        const memoryId = typeof body.memoryId === "string" ? body.memoryId.trim() : "";
        if (!memoryId) {
          return Response.json({ ok: false, error: "memoryId is required." }, { status: 400 });
        }
        const mode = body.mode === "hard_delete" ? "hard_delete" : "soft_retire";
        const result = await stub.forgetMemory({
          memoryId,
          mode,
          reason: typeof body.reason === "string" ? body.reason : undefined,
          retireLinkedEdges: body.retireLinkedEdges !== false,
          clientId
        });
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "consolidate": {
        const result = await stub.runConsolidation("dashboard_ui");
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "conflicts": {
        const status =
          body.status === "pending" || body.status === "resolved" || body.status === "all"
            ? body.status
            : "all";
        const conflicts = await stub.getConflicts({
          status,
          namespace: typeof body.namespace === "string" ? body.namespace : undefined,
          limit: toOptInt(body.limit) ?? 100
        });
        return Response.json({ ok: true, conflicts }, { status: 200 });
      }

      case "audit_conflicts": {
        const result = await stub.auditContradictions({
          memoryId: typeof body.memoryId === "string" ? body.memoryId : undefined,
          hours: toOptNumber(body.hours),
          namespace: typeof body.namespace === "string" ? body.namespace : undefined,
          limit: toOptInt(body.limit)
        });
        return Response.json({ ok: true, ...result }, { status: 200 });
      }

      case "resolve_conflict": {
        const conflictId = toOptInt(body.conflictId);
        const resolution = body.action as ConflictAction;
        if (
          !conflictId ||
          (resolution !== "keep" &&
            resolution !== "supersede" &&
            resolution !== "merge" &&
            resolution !== "dismiss")
        ) {
          return Response.json(
            { ok: false, error: "conflictId and valid action (keep|supersede|merge|dismiss) required." },
            { status: 400 }
          );
        }
        const result = await stub.resolveConflict({
          conflictId,
          action: resolution,
          mergedContent: typeof body.mergedContent === "string" ? body.mergedContent : undefined,
          clientId
        });
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "rollback": {
        const result = await stub.rollbackMutation({
          mutationId: toOptInt(body.mutationId),
          memoryId: typeof body.memoryId === "string" ? body.memoryId : undefined,
          clientId
        });
        return Response.json({ ok: true, result }, { status: 200 });
      }

      case "outcomes": {
        const status =
          body.status === "success" ||
          body.status === "partial" ||
          body.status === "failure" ||
          body.status === "abandoned" ||
          body.status === "all"
            ? body.status
            : "all";
        const outcomes = await stub.getOutcomes({
          namespace: typeof body.namespace === "string" ? body.namespace : undefined,
          status,
          hours: toOptNumber(body.hours),
          limit: toOptInt(body.limit) ?? 30
        });
        return Response.json({ ok: true, outcomes }, { status: 200 });
      }

      case "record_outcome": {
        const sessionId =
          typeof body.sessionId === "string" && body.sessionId.trim()
            ? body.sessionId.trim()
            : `dashboard-${Date.now()}`;
        const taskType = typeof body.taskType === "string" ? body.taskType.trim() : "";
        const query = typeof body.query === "string" ? body.query.trim() : "";
        const resultSummary = typeof body.resultSummary === "string" ? body.resultSummary.trim() : "";
        const status = body.status as OutcomeStatus;
        if (
          !taskType ||
          !query ||
          !resultSummary ||
          (status !== "success" &&
            status !== "partial" &&
            status !== "failure" &&
            status !== "abandoned")
        ) {
          return Response.json(
            { ok: false, error: "taskType, query, resultSummary, and valid status are required." },
            { status: 400 }
          );
        }
        const outcome = await stub.recordOutcome({
          sessionId,
          namespace: typeof body.namespace === "string" ? body.namespace : undefined,
          taskType,
          query,
          status,
          resultSummary,
          failedAttempts: typeof body.failedAttempts === "string" ? body.failedAttempts : undefined,
          citedMemoryIds: Array.isArray(body.citedMemoryIds)
            ? body.citedMemoryIds.map(String)
            : undefined,
          verifier: typeof body.verifier === "string" ? body.verifier : undefined,
          evidenceUri: typeof body.evidenceUri === "string" ? body.evidenceUri : undefined,
          clientId
        });
        return Response.json({ ok: true, outcome }, { status: 200 });
      }

      case "reassign_namespace": {
        const memoryIds = Array.isArray(body.memoryIds)
          ? body.memoryIds.map((id) => String(id).trim()).filter(Boolean)
          : [];
        const sourceEventIds = Array.isArray(body.sourceEventIds)
          ? body.sourceEventIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
          : [];
        const decisionIds = Array.isArray(body.decisionIds)
          ? body.decisionIds.map((id) => String(id).trim()).filter(Boolean)
          : [];
        const targetNamespace =
          typeof body.targetNamespace === "string" ? body.targetNamespace.trim() : "";
        const result = await stub.reassignNamespace({
          memoryIds,
          sourceEventIds,
          decisionIds,
          targetNamespace,
          dryRun: body.dryRun !== false,
          reindexVectors: body.reindexVectors !== false,
          updateEdges: body.updateEdges !== false,
          allowProtected: body.allowProtected === true,
          clientId
        });
        return Response.json(result, { status: 200 });
      }

      case "enqueue_job": {
        const jobType = body.jobType as AsyncJobType;
        if (jobType !== "reindex_memories" && jobType !== "text_replace_cross_layer") {
          return Response.json(
            { ok: false, error: "jobType must be 'reindex_memories' or 'text_replace_cross_layer'." },
            { status: 400 }
          );
        }
        const payload = (
          body.payload && typeof body.payload === "object" ? body.payload : {}
        ) as ReindexMemoriesParams | ReplaceTextAcrossLayersParams;
        const result = await stub.enqueueOrRunJob(jobType, payload);
        return Response.json({ ok: true, ...result }, { status: 200 });
      }

      case "purge_episodic": {
        const result = await stub.purgeEpisodicLogs({
          olderThanHours: toOptNumber(body.olderThanHours),
          onlyConsolidated: body.onlyConsolidated !== false,
          limit: toOptInt(body.limit)
        });
        return Response.json({ ok: true, ...result }, { status: 200 });
      }

      default:
        return Response.json({ ok: false, error: `Unknown dashboard action: ${action}` }, { status: 400 });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ ok: false, error: message }, { status: 200 });
  }
}
