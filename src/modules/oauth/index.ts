/**
 * Barrel exports for the opt-in Lemon Ledger v0.3 OAuth 2.1 / OIDC module.
 */

export {
  DEFAULT_REDIRECT_PRESETS,
  OAUTH_REDIRECT_PRESETS,
  isAllowedRedirectUri,
  isOAuthEnabled,
  loadOAuthConfig,
  normalizeSecretToken,
  resolveAllowedCorsOrigin,
  resolveOAuthSigningSecrets,
  type OAuthConfig,
  type OAuthRedirectPreset,
  type OAuthRedirectPresetSpec
} from "./config";

export {
  resolveOidcMetadata,
  verifyOidcJwt,
  verifyUpstreamOidcToken,
  type ResolvedOidcMetadata,
  type VerifiedOidcIdentity
} from "./oidc";

export {
  authorizeRequest,
  buildCorsHeaders,
  handleCorsPreflight,
  handleOAuthRoute,
  withCorsHeaders,
  type AuthResult
} from "./routes";

export {
  base64UrlToUint8Array,
  consumeAuthCodeJti,
  createSignedToken,
  decryptSecretField,
  encryptSecretField,
  extractBasicAuthCredentials,
  extractClientRateLimitKey,
  fromBase64Url,
  generatePkcePair,
  isAuthRateLimited,
  isTokenRevoked,
  recordAuthFailure,
  revokeTokenJti,
  timingSafeStringEqual,
  toBase64Url,
  uint8ArrayToBase64Url,
  verifyPkceChallenge,
  verifySignedOAuthToken,
  verifySignedToken,
  type SignedOAuthTokenPayload
} from "./tokens";
