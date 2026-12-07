/**
 * Cryptographic helpers for Lemon Ledger v0.3 OAuth 2.1 / OIDC:
 * - Constant-time SHA-256 string comparison
 * - Domain-separated HMAC-SHA256 signed tokens with typ & jti claims (lstate.*, lcode.*, lat.*, lrt.*)
 * - Stateless AES-256-GCM field encryption (for opaque upstream codes & PKCE verifiers)
 * - RFC 7636 PKCE (S256) verification & challenge generation
 * - RFC 6749 §2.3.1 HTTP Basic auth credential extraction
 * - Optional Cloudflare KV (LEDGER_CACHE) fail-closed jti revocation, single-use code replay
 *   prevention, and auth brute-force rate limiting
 */

export function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  return uint8ArrayToBase64Url(bytes);
}

export function fromBase64Url(b64url: string): string {
  const bytes = base64UrlToUint8Array(b64url);
  return new TextDecoder().decode(bytes);
}

export function base64UrlToUint8Array(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
  const raw = atob(b64 + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

export function uint8ArrayToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Constant-time string comparison using SHA-256 digest + full 32-byte XOR accumulation.
 * Eliminates both timing and length side-channels across Workers and Node 22.
 */
export async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b))
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function hmacSign(signingInput: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(signingInput));
  return uint8ArrayToBase64Url(new Uint8Array(sigBuf));
}

async function deriveAesGcmKey(
  secret: string,
  usages: ("encrypt" | "decrypt")[]
): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.digest(
    "SHA-256",
    enc.encode(`lemon-ledger:oauth:aes-gcm:v1:${secret}`)
  );
  return crypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, usages);
}

/**
 * Encrypts a sensitive field (e.g., upstream authorization code or PKCE verifier)
 * using AES-256-GCM with a key derived from the server signing secret.
 */
export async function encryptSecretField(plaintext: string, secret: string): Promise<string> {
  if (!secret) throw new Error("Encryption secret is required");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesGcmKey(secret, ["encrypt"]);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext)
  );
  const cipherBytes = new Uint8Array(cipherBuf);
  const combined = new Uint8Array(iv.length + cipherBytes.length);
  combined.set(iv, 0);
  combined.set(cipherBytes, iv.length);
  return uint8ArrayToBase64Url(combined);
}

/**
 * Decrypts an AES-256-GCM encrypted field across one or more candidate verification secrets.
 */
export async function decryptSecretField(
  ciphertextB64Url: string,
  secretOrSecrets: string | string[]
): Promise<string | null> {
  const secrets = (Array.isArray(secretOrSecrets) ? secretOrSecrets : [secretOrSecrets])
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean);
  if (!ciphertextB64Url || secrets.length === 0) return null;

  let combined: Uint8Array;
  try {
    combined = base64UrlToUint8Array(ciphertextB64Url);
  } catch {
    return null;
  }
  if (combined.length <= 12) return null;

  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);

  for (const secret of secrets) {
    try {
      const key = await deriveAesGcmKey(secret, ["decrypt"]);
      const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
      return new TextDecoder().decode(plainBuf);
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Generates a high-entropy RFC 7636 PKCE code_verifier (43 chars) and its S256 code_challenge.
 */
export async function generatePkcePair(): Promise<{
  codeVerifier: string;
  codeChallenge: string;
}> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const codeVerifier = uint8ArrayToBase64Url(randomBytes);
  const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const codeChallenge = uint8ArrayToBase64Url(new Uint8Array(hashBuf));
  return { codeVerifier, codeChallenge };
}

export interface SignedOAuthTokenPayload {
  typ?: string;
  sub?: string;
  email?: string;
  client_id?: string;
  scope?: string;
  iat?: number;
  exp?: number;
  jti?: string;
  [key: string]: unknown;
}

/**
 * Creates a domain-separated HMAC-SHA256 signed token.
 * Both the token prefix (`${prefix}.${payloadB64}`) and an embedded `typ: prefix` claim
 * are cryptographically bound under the HMAC signature to prevent cross-type prefix swaps.
 */
export async function createSignedToken(
  prefix: string,
  payload: Record<string, unknown>,
  secret: string
): Promise<string> {
  if (!secret) {
    throw new Error("Signing secret is required");
  }
  const jti =
    typeof payload.jti === "string" && payload.jti.trim()
      ? payload.jti.trim()
      : crypto.randomUUID();
  const payloadWithMeta = { ...payload, typ: prefix, jti };
  const payloadB64 = toBase64Url(JSON.stringify(payloadWithMeta));
  const sig = await hmacSign(`${prefix}.${payloadB64}`, secret);
  return `${prefix}.${payloadB64}.${sig}`;
}

export async function verifySignedToken<T extends { typ?: string; exp?: number; jti?: string }>(
  token: string,
  expectedPrefix: string,
  secretOrSecrets: string | string[]
): Promise<T | null> {
  const secrets = (Array.isArray(secretOrSecrets) ? secretOrSecrets : [secretOrSecrets])
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean);

  if (!token || secrets.length === 0 || !token.startsWith(`${expectedPrefix}.`)) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [prefix, payloadB64, sig] = parts;
  if (prefix !== expectedPrefix || !payloadB64 || !sig) return null;

  const signingInput = `${expectedPrefix}.${payloadB64}`;
  let signatureValid = false;
  for (const secret of secrets) {
    const expectedSig = await hmacSign(signingInput, secret);
    if (await timingSafeStringEqual(sig, expectedSig)) {
      signatureValid = true;
      break;
    }
  }
  if (!signatureValid) return null;

  try {
    const decoded = JSON.parse(fromBase64Url(payloadB64)) as T;
    if (decoded.typ !== expectedPrefix) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof decoded.exp === "number" && decoded.exp < nowSec) return null;
    return decoded;
  } catch {
    return null;
  }
}

const REVOKED_JTI_KEY_PREFIX = "oauth:revoked:jti:";
const USED_CODE_KEY_PREFIX = "oauth:used:code:";
const RATE_LIMIT_KEY_PREFIX = "oauth:rl:";

/**
 * Checks whether a token jti is revoked in LEDGER_CACHE KV.
 * Fails closed (returns true) on KV read errors when KV is bound.
 */
export async function isTokenRevoked(
  jti: string | null | undefined,
  kv?: KVNamespace | null
): Promise<boolean> {
  if (!jti || !kv) return false;
  try {
    const val = await kv.get(`${REVOKED_JTI_KEY_PREFIX}${jti}`);
    return val !== null;
  } catch {
    return true;
  }
}

export async function revokeTokenJti(
  jti: string | null | undefined,
  ttlSeconds: number,
  kv?: KVNamespace | null
): Promise<boolean> {
  if (!jti || !kv) return false;
  const safeTtl = Math.max(60, Math.ceil(Number.isFinite(ttlSeconds) ? ttlSeconds : 3600));
  try {
    await kv.put(`${REVOKED_JTI_KEY_PREFIX}${jti}`, "1", { expirationTtl: safeTtl });
    return true;
  } catch {
    return false;
  }
}

/**
 * Prevents replay of single-use authorization codes when LEDGER_CACHE KV is bound.
 * Returns true if the code was newly consumed, false if already used or if KV fails (fail closed).
 */
export async function consumeAuthCodeJti(
  jti: string | null | undefined,
  ttlSeconds: number,
  kv?: KVNamespace | null
): Promise<boolean> {
  if (!jti || !kv) return true;
  const key = `${USED_CODE_KEY_PREFIX}${jti}`;
  try {
    const existing = await kv.get(key);
    if (existing !== null) {
      return false;
    }
    const safeTtl = Math.max(60, Math.ceil(Number.isFinite(ttlSeconds) ? ttlSeconds : 300));
    await kv.put(key, "1", { expirationTtl: safeTtl });
    return true;
  } catch {
    return false;
  }
}

export async function verifySignedOAuthToken<
  T extends { typ?: string; sub?: string; exp?: number; jti?: string } = SignedOAuthTokenPayload
>(
  token: string,
  secrets: string | string[],
  expectedPrefix: "lat" | "lrt" = "lat",
  kv?: KVNamespace | null
): Promise<T | null> {
  const decoded = await verifySignedToken<T>(token, expectedPrefix, secrets);
  if (!decoded) return null;
  if (typeof decoded.sub !== "string" || !decoded.sub.trim()) {
    return null;
  }
  if (kv && decoded.jti && (await isTokenRevoked(decoded.jti, kv))) {
    return null;
  }
  return decoded;
}

const PKCE_VERIFIER_REGEX = /^[A-Za-z0-9\-._~]{43,128}$/;

/**
 * Verifies RFC 7636 PKCE code_verifier against a previously bound code_challenge.
 * Under OAuth 2.1, only S256 is accepted (plain is rejected).
 */
export async function verifyPkceChallenge(
  codeVerifier: string,
  codeChallenge: string | undefined,
  method = "S256",
  requirePkce = true
): Promise<boolean> {
  if (!codeChallenge) {
    return !requirePkce;
  }
  if (!codeVerifier || !PKCE_VERIFIER_REGEX.test(codeVerifier)) {
    return false;
  }
  const normalizedMethod = (method || "S256").toUpperCase();
  if (normalizedMethod !== "S256") {
    return false;
  }
  const hashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const computedChallenge = uint8ArrayToBase64Url(new Uint8Array(hashBuf));
  return timingSafeStringEqual(computedChallenge, codeChallenge);
}

/**
 * Extracts client_id and client_secret from an HTTP Basic Authorization header
 * (per RFC 6749 §2.3.1, URL-decoding components when applicable).
 */
export function extractBasicAuthCredentials(
  authHeader: string | null
): { clientId: string; clientSecret: string } | null {
  if (!authHeader) return null;
  const match = authHeader.trim().match(/^Basic\s+(.+)$/i);
  if (!match) return null;
  try {
    const decoded = atob(match[1].trim());
    const colonIdx = decoded.indexOf(":");
    if (colonIdx < 0) return null;
    const rawId = decoded.slice(0, colonIdx);
    const rawSecret = decoded.slice(colonIdx + 1);
    const safeDecode = (val: string) => {
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    };
    return {
      clientId: safeDecode(rawId),
      clientSecret: safeDecode(rawSecret)
    };
  } catch {
    return null;
  }
}

export function extractClientRateLimitKey(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  if (forwarded) return forwarded;
  return "unknown";
}

export async function isAuthRateLimited(
  clientKey: string,
  maxFailures: number,
  kv?: KVNamespace | null
): Promise<boolean> {
  if (!kv || !clientKey) return false;
  try {
    const raw = await kv.get(`${RATE_LIMIT_KEY_PREFIX}${clientKey}`);
    const count = raw ? Number(raw) : 0;
    return Number.isFinite(count) && count >= maxFailures;
  } catch {
    return false;
  }
}

export async function recordAuthFailure(
  clientKey: string,
  windowSeconds: number,
  kv?: KVNamespace | null
): Promise<number> {
  if (!kv || !clientKey) return 0;
  const key = `${RATE_LIMIT_KEY_PREFIX}${clientKey}`;
  try {
    const raw = await kv.get(key);
    const prev = raw ? Number(raw) : 0;
    const next = (Number.isFinite(prev) ? prev : 0) + 1;
    const safeTtl = Math.max(60, Math.ceil(windowSeconds));
    await kv.put(key, String(next), { expirationTtl: safeTtl });
    return next;
  } catch {
    return 0;
  }
}
