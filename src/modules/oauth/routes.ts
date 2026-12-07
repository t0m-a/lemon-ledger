/**
 * HTTP route handlers, CORS/Origin allowlist, and dual-mode authorization gate
 * for the opt-in Lemon Ledger v0.3 OAuth 2.1 / OIDC connector module.
 *
 * Endpoints (active only when OAuth is enabled via env config):
 * - GET  /.well-known/oauth-protected-resource (+ /mcp aliases)   [RFC 9728]
 * - GET  /.well-known/oauth-authorization-server (+ /mcp aliases) [RFC 8414]
 * - GET  /.well-known/openid-configuration (+ /mcp aliases)       [OIDC Discovery]
 * - GET  /.well-known/jwks.json (+ /mcp/jwks.json)                [Upstream JWKS proxy]
 * - POST /register (+ /mcp/register)                              [RFC 7591 DCR]
 * - GET  /authorize (+ /mcp/authorize)                            [OAuth 2.1 + PKCE]
 * - GET  /callback (+ /mcp/callback)                              [Upstream OIDC callback]
 * - POST /token (+ /mcp/token)                                    [Code exchange + RT rotation]
 * - POST /revoke (+ /mcp/revoke)                                  [RFC 7009 KV jti revocation]
 * - GET|POST /userinfo (+ /mcp/userinfo)                          [OIDC UserInfo]
 */

import type { Env } from "../../types";
import {
  isAllowedRedirectUri,
  loadOAuthConfig,
  normalizeSecretToken,
  resolveAllowedCorsOrigin,
  type OAuthConfig
} from "./config";
import { fetchJwks, resolveOidcMetadata, verifyOidcJwt, verifyUpstreamOidcToken } from "./oidc";
import {
  consumeAuthCodeJti,
  createSignedToken,
  decryptSecretField,
  encryptSecretField,
  extractBasicAuthCredentials,
  extractClientRateLimitKey,
  generatePkcePair,
  isAuthRateLimited,
  recordAuthFailure,
  revokeTokenJti,
  timingSafeStringEqual,
  verifyPkceChallenge,
  verifySignedOAuthToken,
  verifySignedToken,
  type SignedOAuthTokenPayload
} from "./tokens";

const UPSTREAM_FETCH_TIMEOUT_MS = 15_000;
const MAX_OAUTH_BODY_BYTES = 64 * 1024;

export interface AuthResult {
  authorized: boolean;
  mode?: "psk" | "oauth";
  subject?: string;
  email?: string;
  clientId?: string;
  failureResponse?: Response;
}

export function buildCorsHeaders(
  request: Request,
  config: OAuthConfig
): Record<string, string> {
  const allowedOrigin = resolveAllowedCorsOrigin(request.headers.get("Origin"), config);
  if (!allowedOrigin) {
    return {};
  }
  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, X-Ledger-Client-Id",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    "Access-Control-Max-Age": "86400"
  };
  if (allowedOrigin !== "*") {
    headers["Vary"] = "Origin";
  }
  return headers;
}

export function withCorsHeaders(
  response: Response,
  request: Request,
  config: OAuthConfig
): Response {
  const cors = buildCorsHeaders(request, config);
  if (Object.keys(cors).length === 0) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(cors)) {
    if (k === "Vary") {
      const existing = headers.get("Vary");
      headers.set("Vary", existing && !existing.includes("Origin") ? `${existing}, Origin` : "Origin");
    } else {
      headers.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

/**
 * Handles CORS preflight OPTIONS requests when OAuth or explicit CORS origins are enabled.
 * Fail-closed: returns 403 when an explicit disallowed Origin requests preflight.
 */
export function handleCorsPreflight(request: Request, env: Env): Response | null {
  if (request.method !== "OPTIONS") return null;
  const config = loadOAuthConfig(env, request.url);
  if (!config.enabled && config.allowedCorsOrigins.length === 0 && !config.corsWildcard) {
    return null;
  }

  const origin = request.headers.get("Origin");
  const cors = buildCorsHeaders(request, config);
  if (origin && Object.keys(cors).length === 0) {
    return Response.json(
      { ok: false, error: "Origin not allowed." },
      { status: 403 }
    );
  }
  return new Response(null, { status: 204, headers: cors });
}

function unauthorizedJsonRpcResponse(config: OAuthConfig, advertiseOAuth: boolean): Response {
  const wwwAuth =
    advertiseOAuth && config.enabled
      ? `Bearer resource_metadata="${config.serverOrigin}/.well-known/oauth-protected-resource"`
      : "Bearer";
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized" },
      id: null
    },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": wwwAuth
      }
    }
  );
}

function authMisconfiguredJsonRpcResponse(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message: "Server authentication is not configured" },
      id: null
    },
    { status: 503 }
  );
}

function rateLimitedJsonRpcResponse(windowSeconds: number): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message: "Too many authentication failures. Please retry later." },
      id: null
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(Math.max(60, windowSeconds))
      }
    }
  );
}

/**
 * Unified request authorizer supporting static PSK (MCP_BEARER_TOKEN) and optional
 * OAuth 2.1 / OIDC Bearer tokens (when allowOAuth=true and OAuth is enabled).
 * Privileged administrative routes (e.g., Dashboard NOC actions) pass allowOAuth=false
 * to enforce strict PSK-only privilege separation.
 */
export async function authorizeRequest(
  request: Request,
  env: Env,
  options: { allowOAuth: boolean }
): Promise<AuthResult> {
  const config = loadOAuthConfig(env, request.url);
  const expectedPsk = normalizeSecretToken(env.MCP_BEARER_TOKEN);
  const oauthActive = options.allowOAuth && config.enabled;

  if (!expectedPsk && !oauthActive) {
    return {
      authorized: false,
      failureResponse: authMisconfiguredJsonRpcResponse()
    };
  }

  const clientKey = extractClientRateLimitKey(request);
  if (await isAuthRateLimited(clientKey, config.rateLimitMaxFailures, env.LEDGER_CACHE)) {
    return {
      authorized: false,
      failureResponse: rateLimitedJsonRpcResponse(config.rateLimitWindowSeconds)
    };
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader) {
    return {
      authorized: false,
      failureResponse: unauthorizedJsonRpcResponse(config, options.allowOAuth)
    };
  }

  const bearerMatch = authHeader.match(/^Bearer\s+(\S.*)$/i);
  const presentedToken = bearerMatch?.[1]?.trim();
  if (!presentedToken) {
    await recordAuthFailure(clientKey, config.rateLimitWindowSeconds, env.LEDGER_CACHE);
    return {
      authorized: false,
      failureResponse: unauthorizedJsonRpcResponse(config, options.allowOAuth)
    };
  }

  // 1. Static PSK (MCP_BEARER_TOKEN) via constant-time SHA-256 comparison
  if (expectedPsk && (await timingSafeStringEqual(expectedPsk, presentedToken))) {
    return {
      authorized: true,
      mode: "psk"
    };
  }

  // 2. Opt-in OAuth 2.1 / OIDC token verification (only when allowOAuth=true & enabled)
  if (oauthActive) {
    const isLocalPrefix =
      presentedToken.startsWith("lat.") ||
      presentedToken.startsWith("lrt.") ||
      presentedToken.startsWith("lcode.") ||
      presentedToken.startsWith("lstate.");

    // 2a. Signed Lemon Ledger access token (lat.*) with optional KV jti revocation
    if (presentedToken.startsWith("lat.") && config.verificationSecrets.length > 0) {
      const decoded = await verifySignedOAuthToken<SignedOAuthTokenPayload>(
        presentedToken,
        config.verificationSecrets,
        "lat",
        env.LEDGER_CACHE
      );
      if (decoded) {
        return {
          authorized: true,
          mode: "oauth",
          subject: decoded.sub,
          email: decoded.email,
          clientId: decoded.client_id
        };
      }
    }

    // 2b. Direct upstream OIDC JWT / opaque token verification (never forward local prefixes upstream)
    if (!isLocalPrefix && (config.oidcIssuer || (config.jwksUri && config.authorizationEndpoint))) {
      const oidcResult = await verifyUpstreamOidcToken(presentedToken, config, env.LEDGER_CACHE);
      if (oidcResult.valid) {
        return {
          authorized: true,
          mode: "oauth",
          subject: oidcResult.sub,
          email: oidcResult.email,
          clientId: config.clientId || undefined
        };
      }
    }
  }

  await recordAuthFailure(clientKey, config.rateLimitWindowSeconds, env.LEDGER_CACHE);
  return {
    authorized: false,
    failureResponse: unauthorizedJsonRpcResponse(config, options.allowOAuth)
  };
}

/**
 * Streams a request body up to maxBytes, canceling immediately on overflow
 * so chunked/missing Content-Length payloads cannot exhaust Worker memory.
 */
async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const contentLength = Number(request.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return null;
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readBoundedJsonObject(
  request: Request
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: 400 | 413; error: string }> {
  const bytes = await readBoundedBytes(request, MAX_OAUTH_BODY_BYTES);
  if (bytes === null) {
    return { ok: false, status: 413, error: "Request payload too large." };
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes) || "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "Request body must be a JSON object." };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, status: 400, error: "Malformed JSON request body." };
  }
}

async function parseFormOrJsonParams(request: Request): Promise<URLSearchParams | null> {
  const bytes = await readBoundedBytes(request, MAX_OAUTH_BODY_BYTES);
  if (bytes === null) {
    return null;
  }
  const rawBody = new TextDecoder().decode(bytes);
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();

  try {
    if (contentType.includes("application/json")) {
      const parsed = JSON.parse(rawBody || "{}") as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" || typeof v === "number") {
          params.set(k, String(v));
        }
      }
      return params;
    }
    return new URLSearchParams(rawBody);
  } catch {
    return null;
  }
}

function intersectRequestedScopes(rawScope: string | null, allowedScopes: string[]): string {
  const allowedSet = new Set(allowedScopes);
  const requested = (rawScope ?? "")
    .trim()
    .split(/\s+/)
    .filter((s) => s && allowedSet.has(s));
  return requested.length > 0 ? Array.from(new Set(requested)).join(" ") : allowedScopes.join(" ");
}

function oauthJson(
  payload: unknown,
  status: number,
  cors: Record<string, string>,
  noStore = false
): Response {
  const headers: Record<string, string> = { ...cors };
  if (noStore) {
    headers["Cache-Control"] = "no-store";
    headers["Pragma"] = "no-cache";
  }
  return Response.json(payload, { status, headers });
}

/**
 * Handles all opt-in OAuth 2.1 / OIDC discovery, registration, authorization, callback,
 * token, revocation, and userinfo routes. Returns null if OAuth is disabled or the
 * pathname does not match an OAuth route.
 */
export async function handleOAuthRoute(request: Request, env: Env): Promise<Response | null> {
  const config = loadOAuthConfig(env, request.url);
  if (!config.enabled) {
    return null;
  }

  const url = new URL(request.url);
  const { pathname } = url;
  const cors = buildCorsHeaders(request, config);
  const origin = config.serverOrigin;

  // 1. RFC 9728 OAuth Protected Resource Metadata
  if (
    request.method === "GET" &&
    (pathname === "/.well-known/oauth-protected-resource" ||
      pathname === "/.well-known/oauth-protected-resource/mcp" ||
      pathname === "/mcp/.well-known/oauth-protected-resource")
  ) {
    return oauthJson(
      {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: config.scopes
      },
      200,
      cors
    );
  }

  // 2. RFC 8414 OAuth Authorization Server Metadata & OIDC Discovery
  if (
    request.method === "GET" &&
    (pathname === "/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/oauth-authorization-server/mcp" ||
      pathname === "/mcp/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/openid-configuration" ||
      pathname === "/.well-known/openid-configuration/mcp" ||
      pathname === "/mcp/.well-known/openid-configuration")
  ) {
    const discoveryDoc: Record<string, unknown> = {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      userinfo_endpoint: `${origin}/userinfo`,
      jwks_uri: `${origin}/.well-known/jwks.json`,
      registration_endpoint: `${origin}/register`,
      scopes_supported: config.scopes,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      id_token_signing_alg_values_supported: ["RS256", "ES256"],
      subject_types_supported: ["public"]
    };
    if (env.LEDGER_CACHE) {
      discoveryDoc.revocation_endpoint = `${origin}/revoke`;
    }
    return oauthJson(discoveryDoc, 200, cors);
  }

  // 3. Upstream JWKS Proxy (cached 300s via fetchJwks)
  if (
    request.method === "GET" &&
    (pathname === "/.well-known/jwks.json" || pathname === "/mcp/jwks.json")
  ) {
    const metadata = await resolveOidcMetadata(config, env.LEDGER_CACHE);
    if (!metadata?.jwksUri) {
      return oauthJson({ keys: [] }, 200, cors);
    }
    const keys = await fetchJwks(metadata.jwksUri, env.LEDGER_CACHE, false);
    return new Response(JSON.stringify({ keys }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=300",
        ...cors
      }
    });
  }

  // 4. RFC 7591 Dynamic Client Registration (validated against redirect presets + allowlist)
  if (
    request.method === "POST" &&
    (pathname === "/register" || pathname === "/mcp/register")
  ) {
    const parsedBody = await readBoundedJsonObject(request);
    if (!parsedBody.ok) {
      return oauthJson(
        {
          error: parsedBody.status === 413 ? "invalid_request" : "invalid_client_metadata",
          error_description: parsedBody.error
        },
        parsedBody.status,
        cors
      );
    }
    const regBody = parsedBody.data;

    const requestedRedirects = Array.isArray(regBody.redirect_uris)
      ? regBody.redirect_uris.filter((u): u is string => typeof u === "string")
      : [`${origin}/callback`];

    const invalidRedirects = requestedRedirects.filter((uri) => !isAllowedRedirectUri(uri, config));
    if (invalidRedirects.length > 0 || requestedRedirects.length === 0) {
      return oauthJson(
        {
          error: "invalid_redirect_uri",
          error_description: "One or more redirect_uris are not permitted by this server."
        },
        400,
        cors
      );
    }

    const effectiveClientId = config.clientId || "lemon-ledger-oauth-client";

    // Dynamically registered MCP clients are public PKCE clients (never advertise
    // client_secret_post without issuing a distinct downstream client_secret).
    return oauthJson(
      {
        client_id: effectiveClientId,
        client_name:
          typeof regBody.client_name === "string" && regBody.client_name.trim()
            ? regBody.client_name.trim().slice(0, 128)
            : "mcp-oauth-client",
        redirect_uris: requestedRedirects,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none"
      },
      201,
      cors
    );
  }

  // 5. OAuth 2.1 Authorization Endpoint (GET /authorize)
  if (
    request.method === "GET" &&
    (pathname === "/authorize" || pathname === "/mcp/authorize")
  ) {
    if (!config.signingSecret) {
      return oauthJson(
        {
          error: "server_error",
          error_description: "OAuth signing secret is not configured."
        },
        503,
        cors
      );
    }

    const metadata = await resolveOidcMetadata(config, env.LEDGER_CACHE);
    if (!metadata?.authorizationEndpoint) {
      return oauthJson(
        {
          error: "server_error",
          error_description: "Upstream OIDC provider is not configured."
        },
        503,
        cors
      );
    }

    const responseType = url.searchParams.get("response_type") || "code";
    if (responseType !== "code") {
      return oauthJson(
        {
          error: "unsupported_response_type",
          error_description: "Only response_type=code is supported."
        },
        400,
        cors
      );
    }

    const requestedClientId = url.searchParams.get("client_id") || "";
    if (config.clientId && requestedClientId && requestedClientId !== config.clientId) {
      return oauthJson(
        { error: "invalid_client", error_description: "Unknown OAuth client_id." },
        400,
        cors
      );
    }

    const callbackUri = `${origin}/callback`;
    const origRedirectUri = url.searchParams.get("redirect_uri") || callbackUri;
    if (!isAllowedRedirectUri(origRedirectUri, config)) {
      return oauthJson(
        { error: "invalid_request", error_description: "Disallowed redirect_uri." },
        400,
        cors
      );
    }

    const codeChallenge = url.searchParams.get("code_challenge") || "";
    const codeChallengeMethod = (
      url.searchParams.get("code_challenge_method") || "S256"
    ).toUpperCase();

    if (config.requirePkce && !codeChallenge) {
      return oauthJson(
        {
          error: "invalid_request",
          error_description: "PKCE code_challenge (S256) is required by OAuth 2.1."
        },
        400,
        cors
      );
    }

    if (codeChallenge && codeChallengeMethod !== "S256") {
      return oauthJson(
        {
          error: "invalid_request",
          error_description: "Only PKCE code_challenge_method=S256 is supported."
        },
        400,
        cors
      );
    }

    const origState = url.searchParams.get("state") || "";
    const scope = intersectRequestedScopes(url.searchParams.get("scope"), config.scopes);
    const nowSec = Math.floor(Date.now() / 1000);

    // Generate upstream PKCE S256 pair and encrypt verifier inside lstate.* so the
    // downstream client cannot redeem the upstream authorization code directly.
    const upstreamPkce = await generatePkcePair();
    const encryptedUpstreamVerifier = await encryptSecretField(
      upstreamPkce.codeVerifier,
      config.signingSecret
    );

    const signedState = await createSignedToken(
      "lstate",
      {
        r: origRedirectUri,
        s: origState,
        cc: codeChallenge,
        ccm: codeChallenge ? "S256" : "",
        cid: requestedClientId || config.clientId || "lemon-ledger-oauth-client",
        sc: scope,
        uve: encryptedUpstreamVerifier,
        exp: nowSec + 900
      },
      config.signingSecret
    );

    const targetAuthUrl = new URL(metadata.authorizationEndpoint);
    targetAuthUrl.searchParams.set("response_type", "code");
    if (config.clientId) {
      targetAuthUrl.searchParams.set("client_id", config.clientId);
    }
    targetAuthUrl.searchParams.set("redirect_uri", callbackUri);
    targetAuthUrl.searchParams.set("scope", config.scopes.join(" "));
    targetAuthUrl.searchParams.set("state", signedState);
    targetAuthUrl.searchParams.set("code_challenge", upstreamPkce.codeChallenge);
    targetAuthUrl.searchParams.set("code_challenge_method", "S256");

    return Response.redirect(targetAuthUrl.toString(), 302);
  }

  // 6. Upstream OIDC Callback Endpoint (GET /callback)
  if (
    request.method === "GET" &&
    (pathname === "/callback" || pathname === "/mcp/callback")
  ) {
    if (!config.signingSecret) {
      return oauthJson(
        { error: "server_error", error_description: "OAuth signing secret is not configured." },
        503,
        cors
      );
    }

    const rawState = url.searchParams.get("state") || "";
    const upstreamCode = url.searchParams.get("code") || "";
    const upstreamError = url.searchParams.get("error") || "";
    const nowSec = Math.floor(Date.now() / 1000);

    const decoded = await verifySignedToken<{
      typ?: string;
      r?: string;
      s?: string;
      cc?: string;
      ccm?: string;
      cid?: string;
      sc?: string;
      uve?: string;
      exp?: number;
    }>(rawState, "lstate", config.verificationSecrets);

    if (!decoded?.r) {
      return oauthJson(
        { error: "invalid_request", error_description: "Invalid or expired OAuth state." },
        400,
        cors
      );
    }

    if (!isAllowedRedirectUri(decoded.r, config)) {
      return oauthJson(
        { error: "invalid_request", error_description: "Disallowed redirect_uri in state." },
        400,
        cors
      );
    }

    const clientCallback = new URL(decoded.r);
    if (upstreamError || !upstreamCode) {
      clientCallback.searchParams.set("error", upstreamError || "access_denied");
      const errDesc = url.searchParams.get("error_description");
      if (errDesc) clientCallback.searchParams.set("error_description", errDesc);
    } else {
      // Encrypt upstream authorization code with AES-256-GCM so lcode.* is opaque to downstream clients
      const encryptedUpstreamCode = await encryptSecretField(upstreamCode, config.signingSecret);
      const signedCode = await createSignedToken(
        "lcode",
        {
          uce: encryptedUpstreamCode,
          uve: decoded.uve || "",
          r: decoded.r,
          cc: decoded.cc || "",
          ccm: decoded.ccm || "S256",
          cid: decoded.cid || config.clientId || "lemon-ledger-oauth-client",
          sc: decoded.sc || config.scopes.join(" "),
          exp: nowSec + 300
        },
        config.signingSecret
      );
      clientCallback.searchParams.set("code", signedCode);
    }
    if (decoded.s) {
      clientCallback.searchParams.set("state", decoded.s);
    }
    return Response.redirect(clientCallback.toString(), 302);
  }

  // 7. OAuth 2.1 Token Endpoint (POST /token)
  if (
    request.method === "POST" &&
    (pathname === "/token" || pathname === "/mcp/token")
  ) {
    if (!config.signingSecret) {
      return oauthJson(
        { error: "server_error", error_description: "OAuth signing secret is not configured." },
        503,
        cors,
        true
      );
    }

    const params = await parseFormOrJsonParams(request);
    if (!params) {
      return oauthJson(
        { error: "invalid_request", error_description: "Malformed or oversized token request body." },
        400,
        cors,
        true
      );
    }

    const grantType = params.get("grant_type") || "authorization_code";
    const codeParam = params.get("code") || "";
    const refreshParam = params.get("refresh_token") || "";
    const codeVerifier = params.get("code_verifier") || "";
    const reqRedirectUri = params.get("redirect_uri") || "";
    const basicCreds = extractBasicAuthCredentials(request.headers.get("Authorization"));
    const providedClientId = basicCreds?.clientId || params.get("client_id") || "";
    const nowSec = Math.floor(Date.now() / 1000);

    // 7a. Authorization Code Exchange (lcode.*)
    if (grantType === "authorization_code") {
      if (config.clientId && providedClientId && providedClientId !== config.clientId) {
        return oauthJson(
          { error: "invalid_client", error_description: "Invalid OAuth client_id." },
          401,
          cors,
          true
        );
      }

      const decodedCode = await verifySignedToken<{
        typ?: string;
        uce?: string;
        uve?: string;
        r?: string;
        cc?: string;
        ccm?: string;
        cid?: string;
        sc?: string;
        exp?: number;
        jti?: string;
      }>(codeParam, "lcode", config.verificationSecrets);

      if (!decodedCode?.uce) {
        return oauthJson(
          { error: "invalid_grant", error_description: "Invalid or expired authorization code." },
          400,
          cors,
          true
        );
      }

      // RFC 6749 §4.1.3: redirect_uri must be present and match exactly when bound in /authorize
      if (decodedCode.r && reqRedirectUri !== decodedCode.r) {
        return oauthJson(
          { error: "invalid_grant", error_description: "redirect_uri missing or mismatch." },
          400,
          cors,
          true
        );
      }

      if (
        !(await verifyPkceChallenge(
          codeVerifier,
          decodedCode.cc,
          decodedCode.ccm,
          config.requirePkce
        ))
      ) {
        return oauthJson(
          { error: "invalid_grant", error_description: "PKCE code_verifier missing or mismatch." },
          400,
          cors,
          true
        );
      }

      const upstreamCode = await decryptSecretField(decodedCode.uce, config.verificationSecrets);
      const upstreamVerifier = decodedCode.uve
        ? await decryptSecretField(decodedCode.uve, config.verificationSecrets)
        : null;
      if (!upstreamCode) {
        return oauthJson(
          { error: "invalid_grant", error_description: "Authorization code payload could not be decrypted." },
          400,
          cors,
          true
        );
      }

      // Prevent authorization code replay when LEDGER_CACHE KV is bound (fail-closed on KV error)
      const remainingCodeTtl = Math.max(60, (decodedCode.exp ?? nowSec + 300) - nowSec);
      const freshCode = await consumeAuthCodeJti(decodedCode.jti, remainingCodeTtl, env.LEDGER_CACHE);
      if (!freshCode) {
        return oauthJson(
          { error: "invalid_grant", error_description: "Authorization code has already been used." },
          400,
          cors,
          true
        );
      }

      const metadata = await resolveOidcMetadata(config, env.LEDGER_CACHE);
      if (!metadata?.tokenEndpoint) {
        return oauthJson(
          { error: "server_error", error_description: "Upstream OIDC token endpoint unavailable." },
          503,
          cors,
          true
        );
      }

      // Authenticate strictly with server-owned upstream credentials + upstream PKCE verifier
      const upstreamParams = new URLSearchParams();
      upstreamParams.set("grant_type", "authorization_code");
      upstreamParams.set("code", upstreamCode);
      upstreamParams.set("redirect_uri", `${origin}/callback`);
      if (upstreamVerifier) {
        upstreamParams.set("code_verifier", upstreamVerifier);
      }
      if (config.clientId) {
        upstreamParams.set("client_id", config.clientId);
      }
      if (config.clientSecret) {
        upstreamParams.set("client_secret", config.clientSecret);
      }

      const upstreamHeaders: Record<string, string> = {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      };

      let upstreamRes: Response;
      try {
        upstreamRes = await fetch(metadata.tokenEndpoint, {
          method: "POST",
          headers: upstreamHeaders,
          body: upstreamParams.toString(),
          redirect: "manual",
          signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS)
        });
      } catch {
        return oauthJson(
          {
            error: "temporarily_unavailable",
            error_description: "Upstream OIDC token exchange unavailable."
          },
          502,
          cors,
          true
        );
      }

      if (!upstreamRes.ok) {
        return oauthJson(
          {
            error: "invalid_grant",
            error_description: "Upstream OIDC authorization code verification failed."
          },
          400,
          cors,
          true
        );
      }

      const upstreamPayload = (await upstreamRes.json().catch(() => null)) as {
        access_token?: string;
        id_token?: string;
      } | null;

      if (!upstreamPayload || (!upstreamPayload.id_token && !upstreamPayload.access_token)) {
        return oauthJson(
          {
            error: "invalid_grant",
            error_description: "Upstream OIDC response missing identity tokens."
          },
          400,
          cors,
          true
        );
      }

      let verifiedSub = "";
      let verifiedEmail: string | undefined;
      let upstreamIdentityValid = false;

      for (const candidateJwt of [upstreamPayload.id_token, upstreamPayload.access_token]) {
        if (!candidateJwt) continue;
        const jwtRes = await verifyOidcJwt(
          candidateJwt,
          metadata,
          config.clientId,
          env.LEDGER_CACHE
        );
        if (jwtRes.valid && jwtRes.sub) {
          upstreamIdentityValid = true;
          verifiedSub = jwtRes.sub;
          if (jwtRes.email) verifiedEmail = jwtRes.email;
          break;
        }
      }

      if (!upstreamIdentityValid && upstreamPayload.access_token && metadata.userinfoEndpoint) {
        try {
          const uiRes = await fetch(metadata.userinfoEndpoint, {
            headers: {
              Authorization: `Bearer ${upstreamPayload.access_token}`,
              Accept: "application/json"
            },
            signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS)
          });
          if (uiRes.ok) {
            const uiJson = (await uiRes.json().catch(() => null)) as {
              sub?: unknown;
              email?: unknown;
            } | null;
            const sub = typeof uiJson?.sub === "string" ? uiJson.sub.trim() : "";
            if (sub) {
              upstreamIdentityValid = true;
              verifiedSub = sub;
              if (typeof uiJson?.email === "string") verifiedEmail = uiJson.email;
            }
          }
        } catch {
          // Fail closed below
        }
      }

      if (!upstreamIdentityValid || !verifiedSub) {
        return oauthJson(
          {
            error: "invalid_grant",
            error_description: "Upstream OIDC identity verification failed."
          },
          400,
          cors,
          true
        );
      }

      const issuedClientId = decodedCode.cid || config.clientId || "lemon-ledger-oauth-client";
      const scope = decodedCode.sc || config.scopes.join(" ");
      const tokenClaims: Record<string, unknown> = {
        sub: verifiedSub,
        client_id: issuedClientId,
        scope,
        iat: nowSec
      };
      if (verifiedEmail) {
        tokenClaims.email = verifiedEmail;
      }

      const accessToken = await createSignedToken(
        "lat",
        { ...tokenClaims, exp: nowSec + config.accessTokenTtlSeconds },
        config.signingSecret
      );
      const refreshToken = await createSignedToken(
        "lrt",
        { ...tokenClaims, exp: nowSec + config.refreshTokenTtlSeconds },
        config.signingSecret
      );

      return oauthJson(
        {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: config.accessTokenTtlSeconds,
          refresh_token: refreshToken,
          scope
        },
        200,
        cors,
        true
      );
    }

    // 7b. Refresh Token Rotation (lrt.*)
    if (grantType === "refresh_token") {
      if (config.clientId && providedClientId && providedClientId !== config.clientId) {
        return oauthJson(
          { error: "invalid_client", error_description: "Invalid OAuth client_id." },
          401,
          cors,
          true
        );
      }

      const decodedRefresh = await verifySignedOAuthToken<SignedOAuthTokenPayload>(
        refreshParam,
        config.verificationSecrets,
        "lrt",
        env.LEDGER_CACHE
      );

      if (!decodedRefresh) {
        return oauthJson(
          { error: "invalid_grant", error_description: "Invalid, expired, or revoked refresh token." },
          400,
          cors,
          true
        );
      }

      if (config.clientId && decodedRefresh.client_id && decodedRefresh.client_id !== config.clientId) {
        return oauthJson(
          { error: "invalid_grant", error_description: "Refresh token client_id mismatch." },
          400,
          cors,
          true
        );
      }

      // Rotate refresh token: revoke the spent jti in KV when LEDGER_CACHE is bound (fail closed on KV error)
      if (decodedRefresh.jti && env.LEDGER_CACHE) {
        const remainingTtl = Math.max(60, (decodedRefresh.exp ?? nowSec + 3600) - nowSec);
        const revokedOld = await revokeTokenJti(decodedRefresh.jti, remainingTtl, env.LEDGER_CACHE);
        if (!revokedOld) {
          return oauthJson(
            {
              error: "temporarily_unavailable",
              error_description: "Failed to persist refresh token rotation."
            },
            503,
            cors,
            true
          );
        }
      }

      const scope = decodedRefresh.scope || config.scopes.join(" ");
      const refreshedClaims: Record<string, unknown> = {
        sub: decodedRefresh.sub || "authenticated-user",
        client_id: decodedRefresh.client_id || config.clientId || "lemon-ledger-oauth-client",
        scope,
        iat: nowSec
      };
      if (decodedRefresh.email) {
        refreshedClaims.email = decodedRefresh.email;
      }

      const accessToken = await createSignedToken(
        "lat",
        { ...refreshedClaims, exp: nowSec + config.accessTokenTtlSeconds },
        config.signingSecret
      );
      const newRefreshToken = await createSignedToken(
        "lrt",
        { ...refreshedClaims, exp: nowSec + config.refreshTokenTtlSeconds },
        config.signingSecret
      );

      return oauthJson(
        {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: config.accessTokenTtlSeconds,
          refresh_token: newRefreshToken,
          scope
        },
        200,
        cors,
        true
      );
    }

    return oauthJson(
      {
        error: "unsupported_grant_type",
        error_description: "Supported grant types are authorization_code and refresh_token."
      },
      400,
      cors,
      true
    );
  }

  // 8. RFC 7009 Token Revocation Endpoint (POST /revoke)
  if (
    request.method === "POST" &&
    (pathname === "/revoke" || pathname === "/mcp/revoke")
  ) {
    if (!env.LEDGER_CACHE) {
      return oauthJson(
        {
          error: "unsupported_operation",
          error_description: "Token revocation requires LEDGER_CACHE KV binding."
        },
        501,
        cors,
        true
      );
    }

    const params = await parseFormOrJsonParams(request);
    if (!params) {
      return oauthJson(
        { error: "invalid_request", error_description: "Malformed or oversized revocation request." },
        400,
        cors,
        true
      );
    }
    const token = params.get("token")?.trim() || "";
    const nowSec = Math.floor(Date.now() / 1000);

    if (token && config.verificationSecrets.length > 0) {
      const prefix = token.startsWith("lrt.") ? "lrt" : token.startsWith("lat.") ? "lat" : "";
      if (prefix) {
        const decoded = await verifySignedToken<SignedOAuthTokenPayload>(
          token,
          prefix,
          config.verificationSecrets
        );
        if (decoded?.jti) {
          const remainingTtl = Math.max(60, (decoded.exp ?? nowSec + 3600) - nowSec);
          const persisted = await revokeTokenJti(decoded.jti, remainingTtl, env.LEDGER_CACHE);
          if (!persisted) {
            return oauthJson(
              {
                error: "temporarily_unavailable",
                error_description: "Failed to persist token revocation."
              },
              503,
              cors,
              true
            );
          }
        }
      }
    }

    // Per RFC 7009 §2.2, return 200 OK once revocation is persisted (or for unrecognized tokens)
    return oauthJson({ revoked: true }, 200, cors, true);
  }

  // 9. OIDC UserInfo Endpoint (GET|POST /userinfo)
  if (
    (request.method === "GET" || request.method === "POST") &&
    (pathname === "/userinfo" || pathname === "/mcp/userinfo")
  ) {
    const authHeader = request.headers.get("Authorization") || "";
    const bearerMatch = authHeader.match(/^Bearer\s+(\S.*)$/i);
    const presented = bearerMatch?.[1]?.trim() || "";

    if (!presented) {
      return oauthJson(
        { error: "invalid_token", error_description: "Bearer token required." },
        401,
        cors,
        true
      );
    }

    // Never forward static PSK or non-access local tokens (lstate/lcode/lrt) to upstream IdP
    const expectedPsk = normalizeSecretToken(env.MCP_BEARER_TOKEN);
    if (
      (expectedPsk && (await timingSafeStringEqual(expectedPsk, presented))) ||
      presented.startsWith("lstate.") ||
      presented.startsWith("lcode.") ||
      presented.startsWith("lrt.")
    ) {
      return oauthJson(
        { error: "invalid_token", error_description: "Token is not valid for userinfo." },
        401,
        cors,
        true
      );
    }

    if (presented.startsWith("lat.") && config.verificationSecrets.length > 0) {
      const decoded = await verifySignedOAuthToken<SignedOAuthTokenPayload>(
        presented,
        config.verificationSecrets,
        "lat",
        env.LEDGER_CACHE
      );
      if (decoded) {
        const responseClaims: Record<string, unknown> = {
          sub: decoded.sub || "authenticated-user"
        };
        if (decoded.email) {
          responseClaims.email = decoded.email;
        }
        return oauthJson(responseClaims, 200, cors, true);
      }
      return oauthJson(
        { error: "invalid_token", error_description: "Invalid, expired, or revoked access token." },
        401,
        cors,
        true
      );
    }

    const metadata = await resolveOidcMetadata(config, env.LEDGER_CACHE);
    if (metadata?.userinfoEndpoint) {
      try {
        const uiRes = await fetch(metadata.userinfoEndpoint, {
          method: request.method,
          headers: {
            Authorization: authHeader,
            Accept: "application/json"
          },
          signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS)
        });
        const body = await uiRes.text();
        return new Response(body, {
          status: uiRes.status,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            ...cors
          }
        });
      } catch {
        return oauthJson(
          { error: "temporarily_unavailable", error_description: "Upstream userinfo unreachable." },
          502,
          cors,
          true
        );
      }
    }

    return oauthJson(
      { error: "invalid_token", error_description: "Token could not be verified." },
      401,
      cors,
      true
    );
  }

  return null;
}
