/**
 * Generic OIDC upstream verification & discovery connector for Lemon Ledger v0.3.
 *
 * Compatible with Cloudflare Access OIDC as well as any standard OIDC provider
 * (Auth0, Okta, Keycloak, Google, Microsoft Entra ID, Authentik, etc.).
 * Supports RS256 and ES256 JWKS verification, 300s KV/Cache API caching,
 * automatic key-rotation refetch on kid miss, and /userinfo fallback.
 */

import type { OAuthConfig } from "./config";
import { base64UrlToUint8Array, fromBase64Url } from "./tokens";

export interface ResolvedOidcMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string;
}

export interface VerifiedOidcIdentity {
  valid: boolean;
  sub?: string;
  email?: string;
  exp?: number;
}

const UPSTREAM_FETCH_TIMEOUT_MS = 15_000;
const CACHE_TTL_SECONDS = 300;
const JWKS_REFRESH_COOLDOWN_MS = 60_000;
const jwksRefreshCooldownMap = new Map<string, number>();

async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isCloudflareAccessIssuer(issuer: string): boolean {
  return /\/cdn-cgi\/access\/sso\/oidc\//i.test(issuer);
}

function getDefaultCache(): Cache | null {
  return typeof caches !== "undefined" && caches?.default ? caches.default : null;
}

async function readCachedJson<T>(
  kvKey: string,
  cacheUrl: string,
  kv?: KVNamespace | null
): Promise<T | null> {
  if (kv) {
    try {
      const raw = await kv.get(kvKey);
      if (raw) return JSON.parse(raw) as T;
    } catch {
      // Fall through to Cache API
    }
  }
  const cache = getDefaultCache();
  if (cache) {
    try {
      const cached = await cache.match(new Request(cacheUrl));
      if (cached) {
        return (await cached.json()) as T;
      }
    } catch {
      // Ignore cache read errors
    }
  }
  return null;
}

async function writeCachedJson(
  kvKey: string,
  cacheUrl: string,
  value: unknown,
  ttlSeconds: number,
  kv?: KVNamespace | null
): Promise<void> {
  const serialized = JSON.stringify(value);
  if (kv) {
    try {
      await kv.put(kvKey, serialized, { expirationTtl: ttlSeconds });
      return;
    } catch {
      // Fall through to Cache API
    }
  }
  const cache = getDefaultCache();
  if (cache) {
    try {
      await cache.put(
        new Request(cacheUrl),
        new Response(serialized, {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": `max-age=${ttlSeconds}`
          }
        })
      );
    } catch {
      // Ignore cache write errors
    }
  }
}

/**
 * Resolves upstream OIDC endpoints from explicit config overrides, Cloudflare Access
 * conventions, or standard `${issuer}/.well-known/openid-configuration` discovery.
 */
export async function resolveOidcMetadata(
  config: OAuthConfig,
  kv?: KVNamespace | null
): Promise<ResolvedOidcMetadata | null> {
  const issuer = config.oidcIssuer.replace(/\/+$/, "");
  if (
    config.authorizationEndpoint &&
    config.tokenEndpoint &&
    config.jwksUri &&
    config.userinfoEndpoint
  ) {
    return {
      issuer: issuer || new URL(config.authorizationEndpoint).origin,
      authorizationEndpoint: config.authorizationEndpoint,
      tokenEndpoint: config.tokenEndpoint,
      jwksUri: config.jwksUri,
      userinfoEndpoint: config.userinfoEndpoint
    };
  }

  if (!issuer) return null;

  // Cloudflare Access OIDC uses deterministic paths under the issuer base
  if (isCloudflareAccessIssuer(issuer)) {
    return {
      issuer,
      authorizationEndpoint: config.authorizationEndpoint || `${issuer}/authorization`,
      tokenEndpoint: config.tokenEndpoint || `${issuer}/token`,
      jwksUri: config.jwksUri || `${issuer}/jwks`,
      userinfoEndpoint: config.userinfoEndpoint || `${issuer}/userinfo`
    };
  }

  const issuerHash = await sha256Hex(issuer);
  const kvKey = `oidc:discovery:${issuerHash}`;
  const cacheUrl = `https://oauth-cache.internal/oidc-discovery/${issuerHash}`;

  let discovered = await readCachedJson<Record<string, unknown>>(kvKey, cacheUrl, kv);
  if (!discovered) {
    try {
      const res = await fetch(`${issuer}/.well-known/openid-configuration`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS)
      });
      if (res.ok) {
        discovered = (await res.json()) as Record<string, unknown>;
        await writeCachedJson(kvKey, cacheUrl, discovered, CACHE_TTL_SECONDS, kv);
      }
    } catch {
      // Fall through to conventional paths if explicit endpoints exist
    }
  }

  const authEp =
    config.authorizationEndpoint ||
    (typeof discovered?.authorization_endpoint === "string"
      ? discovered.authorization_endpoint
      : "");
  const tokenEp =
    config.tokenEndpoint ||
    (typeof discovered?.token_endpoint === "string" ? discovered.token_endpoint : "");
  const jwksUri =
    config.jwksUri || (typeof discovered?.jwks_uri === "string" ? discovered.jwks_uri : "");
  const userinfoEp =
    config.userinfoEndpoint ||
    (typeof discovered?.userinfo_endpoint === "string" ? discovered.userinfo_endpoint : "");

  if (!authEp || !tokenEp || !jwksUri) {
    return null;
  }

  return {
    issuer:
      typeof discovered?.issuer === "string" && discovered.issuer.trim()
        ? discovered.issuer.replace(/\/+$/, "")
        : issuer,
    authorizationEndpoint: authEp,
    tokenEndpoint: tokenEp,
    jwksUri,
    userinfoEndpoint: userinfoEp
  };
}

export interface JwkKey extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export async function fetchJwks(
  jwksUri: string,
  kv?: KVNamespace | null,
  bypassCache = false
): Promise<JwkKey[]> {
  const uriHash = await sha256Hex(jwksUri);
  const kvKey = `oidc:jwks:${uriHash}`;
  const cacheUrl = `https://oauth-cache.internal/oidc-jwks/${uriHash}`;

  if (bypassCache) {
    const lastRefresh = jwksRefreshCooldownMap.get(uriHash) ?? 0;
    if (Date.now() - lastRefresh < JWKS_REFRESH_COOLDOWN_MS) {
      bypassCache = false;
    } else {
      jwksRefreshCooldownMap.set(uriHash, Date.now());
    }
  }

  if (!bypassCache) {
    const cached = await readCachedJson<{ keys?: JwkKey[] }>(kvKey, cacheUrl, kv);
    if (cached && Array.isArray(cached.keys)) {
      return cached.keys;
    }
  }

  try {
    const res = await fetch(jwksUri, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS)
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { keys?: JwkKey[] };
    const keys = Array.isArray(body.keys) ? body.keys : [];
    if (keys.length > 0) {
      await writeCachedJson(kvKey, cacheUrl, { keys }, CACHE_TTL_SECONDS, kv);
    }
    return keys;
  } catch {
    return [];
  }
}

async function verifyJwtSignature(
  alg: string,
  jwk: JwkKey,
  signingInput: string,
  signatureB64Url: string
): Promise<boolean> {
  const data = new TextEncoder().encode(signingInput);
  const signature = base64UrlToUint8Array(signatureB64Url);

  if (alg === "RS256") {
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, signature, data);
  }

  if (alg === "ES256") {
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, cryptoKey, signature, data);
  }

  return false;
}

/**
 * Cryptographically verifies an upstream OIDC JWT (RS256 or ES256) against JWKS,
 * validating iss, aud/azp/client_id, exp, and nbf claims.
 */
export async function verifyOidcJwt(
  token: string,
  metadata: ResolvedOidcMetadata,
  expectedClientId: string,
  kv?: KVNamespace | null
): Promise<VerifiedOidcIdentity> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return { valid: false };

    const header = JSON.parse(fromBase64Url(parts[0])) as { kid?: string; alg?: string };
    if (header.alg !== "RS256" && header.alg !== "ES256") {
      return { valid: false };
    }

    const payload = JSON.parse(fromBase64Url(parts[1])) as {
      iss?: string;
      aud?: string | string[];
      azp?: string;
      exp?: number;
      nbf?: number;
      client_id?: string;
      sub?: string;
      email?: string;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp < nowSec) return { valid: false };
    if (typeof payload.nbf === "number" && payload.nbf > nowSec + 60) return { valid: false };

    const normalizedIss = typeof payload.iss === "string" ? payload.iss.replace(/\/+$/, "") : "";
    if (!normalizedIss || normalizedIss !== metadata.issuer.replace(/\/+$/, "")) {
      return { valid: false };
    }

    const clientId = expectedClientId.trim();
    if (!clientId) {
      return { valid: false };
    }

    // Strict audience validation: never allow azp/client_id to override a mismatched aud
    if (payload.aud !== undefined) {
      const audMatch = Array.isArray(payload.aud)
        ? payload.aud.includes(clientId)
        : payload.aud === clientId;
      if (!audMatch) return { valid: false };
    } else if (payload.client_id !== clientId) {
      return { valid: false };
    }

    let keys = await fetchJwks(metadata.jwksUri, kv, false);
    let matchingKey = header.kid ? keys.find((k) => k.kid === header.kid) : keys[0];

    // If kid not found in cached JWKS, bypass cache once to handle upstream key rotation
    if (!matchingKey && header.kid) {
      keys = await fetchJwks(metadata.jwksUri, kv, true);
      matchingKey = keys.find((k) => k.kid === header.kid);
    }
    if (!matchingKey) return { valid: false };

    const verified = await verifyJwtSignature(
      header.alg,
      matchingKey,
      `${parts[0]}.${parts[1]}`,
      parts[2]
    );
    if (!verified) return { valid: false };

    const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
    if (!sub) return { valid: false };

    return {
      valid: true,
      sub,
      email: payload.email,
      exp: payload.exp
    };
  } catch {
    return { valid: false };
  }
}

/**
 * Verifies an upstream OIDC access or ID token directly (JWKS first, then /userinfo fallback),
 * caching verified token hashes for up to min(300s, exp - now) in KV or Cache API.
 */
export async function verifyUpstreamOidcToken(
  token: string,
  config: OAuthConfig,
  kv?: KVNamespace | null
): Promise<VerifiedOidcIdentity> {
  if (!token || !config.clientId.trim()) return { valid: false };

  const metadata = await resolveOidcMetadata(config, kv);
  if (!metadata) return { valid: false };

  const nowSec = Math.floor(Date.now() / 1000);
  const tokenHash = await sha256Hex(token);
  const kvKey = `oidc:token:ok:${tokenHash}`;
  const cacheUrl = `https://oauth-cache.internal/oidc-token/${tokenHash}`;

  const cached = await readCachedJson<VerifiedOidcIdentity>(kvKey, cacheUrl, kv);
  if (cached?.valid && cached.sub) {
    if (typeof cached.exp !== "number" || cached.exp > nowSec) {
      return cached;
    }
  }

  // 1. If the token is a JWT (3 dot-separated segments), verify strictly via JWKS + iss/aud/exp/nbf.
  // Never fall back to /userinfo for a rejected JWT (prevents aud/iss bypasses on cross-app JWTs).
  if (token.split(".").length === 3) {
    const jwtCheck = await verifyOidcJwt(token, metadata, config.clientId, kv);
    if (jwtCheck.valid) {
      const remainingSec =
        typeof jwtCheck.exp === "number" ? Math.max(1, jwtCheck.exp - nowSec) : CACHE_TTL_SECONDS;
      const effectiveTtl = Math.min(CACHE_TTL_SECONDS, remainingSec);
      await writeCachedJson(kvKey, cacheUrl, jwtCheck, Math.max(60, effectiveTtl), kv);
      return jwtCheck;
    }
    return { valid: false };
  }

  // 2. Fallback for opaque (non-JWT) upstream access tokens via /userinfo
  if (metadata.userinfoEndpoint) {
    try {
      const res = await fetch(metadata.userinfoEndpoint, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json"
        },
        signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT_MS)
      });
      if (res.ok) {
        const ui = (await res.json().catch(() => null)) as { sub?: unknown; email?: unknown } | null;
        const sub = typeof ui?.sub === "string" ? ui.sub.trim() : "";
        if (!sub) return { valid: false };
        const identity: VerifiedOidcIdentity = {
          valid: true,
          sub,
          email: typeof ui?.email === "string" ? ui.email : undefined
        };
        await writeCachedJson(kvKey, cacheUrl, identity, CACHE_TTL_SECONDS, kv);
        return identity;
      }
    } catch {
      // Fail closed
    }
  }

  return { valid: false };
}
