/**
 * Declarative configuration for the opt-in Lemon Ledger v0.3 OAuth 2.1 / OIDC module.
 *
 * OAuth is disabled by default so 5-minute Bearer-token deployments expose zero extra
 * routes or attack surface. Enable by setting OAUTH_ENABLED="true" or configuring
 * an upstream OIDC issuer (OAUTH_OIDC_ISSUER or OAUTH_TEAM_DOMAIN + OAUTH_CLIENT_ID).
 */

import type { Env } from "../../types";

export type OAuthRedirectPreset = "claude" | "chatgpt" | "gemini" | "loopback";

export interface OAuthRedirectPresetSpec {
  hosts: readonly string[];
  suffixes: readonly string[];
  origins: readonly string[];
  allowLoopback?: boolean;
}

export const OAUTH_REDIRECT_PRESETS: Readonly<Record<OAuthRedirectPreset, OAuthRedirectPresetSpec>> =
  {
    claude: {
      hosts: ["claude.ai", "anthropic.com"],
      suffixes: [".claude.ai", ".anthropic.com"],
      origins: ["https://claude.ai"]
    },
    chatgpt: {
      hosts: ["chatgpt.com", "chat.openai.com", "platform.openai.com", "openai.com"],
      suffixes: [".chatgpt.com", ".openai.com"],
      origins: ["https://chatgpt.com", "https://chat.openai.com"]
    },
    gemini: {
      hosts: ["google.com", "gemini.google.com", "aistudio.google.com", "accounts.google.com"],
      suffixes: [
        ".google.com",
        ".googleusercontent.com",
        ".googleapis.com",
        ".withgoogle.com",
        ".google.dev",
        ".cloud.google"
      ],
      origins: ["https://gemini.google.com", "https://aistudio.google.com"]
    },
    loopback: {
      hosts: [],
      suffixes: [],
      origins: [],
      allowLoopback: true
    }
  };

export const DEFAULT_REDIRECT_PRESETS: readonly OAuthRedirectPreset[] = [
  "claude",
  "chatgpt",
  "gemini",
  "loopback"
];

export interface OAuthConfig {
  enabled: boolean;
  serverOrigin: string;
  clientId: string;
  clientSecret: string;
  oidcIssuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string;
  scopes: string[];
  requirePkce: boolean;
  allowInsecureIssuer: boolean;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  redirectPresets: OAuthRedirectPreset[];
  extraRedirectOrigins: string[];
  allowedCorsOrigins: string[];
  corsWildcard: boolean;
  rateLimitMaxFailures: number;
  rateLimitWindowSeconds: number;
  signingSecret: string;
  verificationSecrets: string[];
}

export function normalizeSecretToken(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .replace(/^MCP_BEARER_TOKEN\s*=\s*/i, "")
    .replace(/^Bearer\s+/i, "")
    .replace(/^["']+|["']+$/g, "")
    .trim();
}

/**
 * Resolves dual-key OAuth signing and verification secrets.
 * Prefers dedicated OAUTH_HMAC_SECRET for signing while accepting both
 * OAUTH_HMAC_SECRET and MCP_BEARER_TOKEN during zero-downtime key rotation.
 */
export function resolveOAuthSigningSecrets(
  oauthHmacSecret?: string | null,
  mcpBearerToken?: string | null
): { signingSecret: string; verificationSecrets: string[] } {
  const hmac = normalizeSecretToken(oauthHmacSecret);
  const bearer = normalizeSecretToken(mcpBearerToken);
  const signingSecret = hmac || bearer;
  const verificationSecrets = Array.from(new Set([hmac, bearer].filter(Boolean)));
  return { signingSecret, verificationSecrets };
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function normalizeOriginUrl(raw: string | undefined, allowInsecure: boolean): string {
  if (!raw || !raw.trim()) return "";
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && !(allowInsecure && parsed.protocol === "http:")) {
      return "";
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function isOAuthEnabled(env: Partial<Env>): boolean {
  const flag = env.OAUTH_ENABLED?.trim().toLowerCase();
  if (flag === "false" || flag === "0" || flag === "off") {
    return false;
  }
  if (flag === "true" || flag === "1" || flag === "on") {
    return true;
  }
  const hasExplicitIssuer = Boolean(env.OAUTH_OIDC_ISSUER?.trim());
  const hasTeamAndClient = Boolean(env.OAUTH_TEAM_DOMAIN?.trim() && env.OAUTH_CLIENT_ID?.trim());
  return hasExplicitIssuer || hasTeamAndClient;
}

export function loadOAuthConfig(env: Partial<Env>, requestUrl: string | URL): OAuthConfig {
  const reqUrl = typeof requestUrl === "string" ? new URL(requestUrl) : requestUrl;
  const allowInsecureIssuer = env.ALLOW_INSECURE_OIDC_ISSUER?.trim().toLowerCase() === "true";

  const configuredOrigin = normalizeOriginUrl(env.OAUTH_SERVER_ORIGIN, true);
  const serverOrigin = configuredOrigin ? new URL(configuredOrigin).origin : reqUrl.origin;

  const enabled = isOAuthEnabled(env);
  const clientId = env.OAUTH_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.OAUTH_CLIENT_SECRET?.trim() ?? "";

  let oidcIssuer = normalizeOriginUrl(env.OAUTH_OIDC_ISSUER, allowInsecureIssuer);
  if (!oidcIssuer && env.OAUTH_TEAM_DOMAIN?.trim() && clientId) {
    const teamBase = normalizeOriginUrl(env.OAUTH_TEAM_DOMAIN, allowInsecureIssuer);
    if (teamBase) {
      oidcIssuer = `${teamBase}/cdn-cgi/access/sso/oidc/${encodeURIComponent(clientId)}`;
    }
  }

  const authorizationEndpoint = normalizeOriginUrl(
    env.OAUTH_AUTHORIZATION_ENDPOINT,
    allowInsecureIssuer
  );
  const tokenEndpoint = normalizeOriginUrl(env.OAUTH_TOKEN_ENDPOINT, allowInsecureIssuer);
  const jwksUri = normalizeOriginUrl(env.OAUTH_JWKS_URI, allowInsecureIssuer);
  const userinfoEndpoint = normalizeOriginUrl(env.OAUTH_USERINFO_ENDPOINT, allowInsecureIssuer);

  const scopes = parseCsvList(env.OAUTH_SCOPES);
  const effectiveScopes = scopes.length > 0 ? scopes : ["openid", "email", "profile"];

  const requirePkce = env.OAUTH_REQUIRE_PKCE?.trim().toLowerCase() !== "false";

  const rawPresets = parseCsvList(env.OAUTH_REDIRECT_PRESETS).map((p) => p.toLowerCase());
  const redirectPresets: OAuthRedirectPreset[] =
    rawPresets.length > 0
      ? rawPresets.filter((p): p is OAuthRedirectPreset => p in OAUTH_REDIRECT_PRESETS)
      : [...DEFAULT_REDIRECT_PRESETS];

  const extraRedirectOrigins = parseCsvList(env.OAUTH_ALLOWED_REDIRECT_ORIGINS);

  const rawCors = parseCsvList(env.OAUTH_ALLOWED_ORIGINS);
  const corsWildcard = rawCors.includes("*");
  const allowedCorsOrigins = rawCors.filter((o) => o !== "*");

  const accessTokenTtlSeconds = clampInt(env.OAUTH_ACCESS_TOKEN_TTL_SECONDS, 60, 2592000, 3600);
  const refreshTokenTtlSeconds = clampInt(
    env.OAUTH_REFRESH_TOKEN_TTL_SECONDS,
    300,
    31536000,
    2592000
  );

  const rateLimitMaxFailures = clampInt(env.OAUTH_RATE_LIMIT_MAX_FAILURES, 3, 500, 15);
  const rateLimitWindowSeconds = clampInt(env.OAUTH_RATE_LIMIT_WINDOW_SECONDS, 60, 86400, 600);

  const { signingSecret, verificationSecrets } = resolveOAuthSigningSecrets(
    env.OAUTH_HMAC_SECRET,
    env.MCP_BEARER_TOKEN
  );

  return {
    enabled,
    serverOrigin,
    clientId,
    clientSecret,
    oidcIssuer,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
    userinfoEndpoint,
    scopes: effectiveScopes,
    requirePkce,
    allowInsecureIssuer,
    accessTokenTtlSeconds,
    refreshTokenTtlSeconds,
    redirectPresets,
    extraRedirectOrigins,
    allowedCorsOrigins,
    corsWildcard,
    rateLimitMaxFailures,
    rateLimitWindowSeconds,
    signingSecret,
    verificationSecrets
  };
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

function matchesHostOrOriginEntry(parsed: URL, entry: string): boolean {
  if (entry.startsWith("http://") || entry.startsWith("https://")) {
    try {
      const allowedUrl = new URL(entry);
      return parsed.origin === allowedUrl.origin;
    } catch {
      return false;
    }
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  const normEntry = entry.toLowerCase();
  if (normEntry.startsWith("*.")) {
    const suffix = normEntry.slice(1);
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === normEntry;
}

/**
 * Validates OAuth redirect_uri values against RFC 6749 §3.1.2 + enabled multi-client presets:
 *  - Forbids fragments (#), embedded credentials, and URIs > 2048 chars
 *  - Permits same-origin HTTPS callbacks
 *  - Permits RFC 8252 §7.3 loopback URIs when the "loopback" preset is enabled
 *  - Permits HTTPS hosts/suffixes from enabled client presets (claude, chatgpt, gemini)
 *  - Permits operator-configured OAUTH_ALLOWED_REDIRECT_ORIGINS entries
 */
export function isAllowedRedirectUri(rawUri: string, config: OAuthConfig): boolean {
  if (!rawUri || rawUri.length > 2048) return false;

  let parsed: URL;
  let serverUrl: URL;
  try {
    parsed = new URL(rawUri);
    serverUrl = new URL(config.serverOrigin);
  } catch {
    return false;
  }

  // RFC 6749 §3.1.2: forbid fragments and embedded credentials
  if (parsed.hash || parsed.username || parsed.password) {
    return false;
  }

  // 1. Same origin as this Lemon Ledger server (HTTPS only)
  if (parsed.origin === serverUrl.origin && parsed.protocol === "https:") {
    return true;
  }

  const host = parsed.hostname.toLowerCase();

  // 2. Enabled client presets
  for (const presetName of config.redirectPresets) {
    const spec = OAUTH_REDIRECT_PRESETS[presetName];
    if (!spec) continue;
    if (spec.allowLoopback && parsed.protocol === "http:" && isLoopbackHost(host)) {
      return true;
    }
    if (parsed.protocol === "https:") {
      if (spec.hosts.includes(host)) return true;
      if (spec.suffixes.some((suffix) => host.endsWith(suffix) && host.length > suffix.length)) {
        return true;
      }
    }
  }

  // 3. Operator-configured extra redirect origins / hosts / wildcard subdomains
  for (const entry of config.extraRedirectOrigins) {
    if (matchesHostOrOriginEntry(parsed, entry)) {
      return true;
    }
  }

  return false;
}

/**
 * Evaluates whether a browser Origin header is permitted by the CORS allowlist.
 * Fail-closed: returns null if the Origin is not allowed.
 */
export function resolveAllowedCorsOrigin(
  requestOrigin: string | null,
  config: OAuthConfig
): string | null {
  if (config.corsWildcard) {
    return "*";
  }
  if (!requestOrigin || !requestOrigin.trim()) {
    return null;
  }

  let parsed: URL;
  let serverUrl: URL;
  try {
    parsed = new URL(requestOrigin.trim());
    serverUrl = new URL(config.serverOrigin);
  } catch {
    return null;
  }

  if (parsed.origin === "null") {
    return null;
  }

  // Same-origin is always permitted
  if (parsed.origin === serverUrl.origin) {
    return parsed.origin;
  }

  // If operator explicitly configured OAUTH_ALLOWED_ORIGINS, enforce that exact allowlist
  if (config.allowedCorsOrigins.length > 0) {
    for (const entry of config.allowedCorsOrigins) {
      if (matchesHostOrOriginEntry(parsed, entry)) {
        return parsed.origin;
      }
    }
    return null;
  }

  // Otherwise, when OAuth is enabled, derive allowed browser origins from enabled presets + extra redirect origins
  if (config.enabled) {
    const host = parsed.hostname.toLowerCase();
    for (const presetName of config.redirectPresets) {
      const spec = OAUTH_REDIRECT_PRESETS[presetName];
      if (!spec) continue;
      if (spec.allowLoopback && parsed.protocol === "http:" && isLoopbackHost(host)) {
        return parsed.origin;
      }
      if (parsed.protocol === "https:") {
        if (spec.hosts.includes(host)) return parsed.origin;
        if (spec.suffixes.some((suffix) => host.endsWith(suffix) && host.length > suffix.length)) {
          return parsed.origin;
        }
      }
    }
    for (const entry of config.extraRedirectOrigins) {
      if (matchesHostOrOriginEntry(parsed, entry)) {
        return parsed.origin;
      }
    }
  }

  return null;
}
