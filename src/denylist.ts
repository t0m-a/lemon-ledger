/**
 * Opt-in content policy guard driven solely by `CONTENT_DENYLIST_B64`.
 * Contains zero hardcoded personal rules; when unset or empty, all content is allowed.
 */

import { isSafeRegexPattern } from "./config";

export const GENERIC_CONTENT_POLICY_MESSAGE = "Content blocked by configured denylist policy";

export interface ContentPolicyCheckResult {
  allowed: boolean;
  matchedPatterns: string[];
  reason?: string;
}

export class ContentPolicyError extends Error {
  readonly matchedPatterns: string[];

  constructor(matchedPatterns: string[], message?: string) {
    super(message ?? GENERIC_CONTENT_POLICY_MESSAGE);
    this.name = "ContentPolicyError";
    this.matchedPatterns = [...matchedPatterns];
  }
}

function decodeBase64Utf8(b64?: string): string {
  if (!b64) return "";

  const compact = b64.replace(/\s+/g, "");
  if (!compact) return "";

  const standard = compact.replace(/-/g, "+").replace(/_/g, "/");
  if (standard.length % 4 === 1) return "";

  const padLen = (4 - (standard.length % 4)) % 4;
  const padded = standard + "=".repeat(padLen);

  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
}

function safeCompileRegex(pattern: string): RegExp | null {
  const trimmed = pattern.trim();
  if (!trimmed || !isSafeRegexPattern(trimmed)) return null;
  try {
    return new RegExp(trimmed, "i");
  } catch {
    return null;
  }
}

/**
 * Decodes and compiles regex patterns from `CONTENT_DENYLIST_B64`.
 * Supports a base64-encoded JSON array of pattern strings or newline-separated patterns.
 * Invalid base64 or malformed individual regexes are safely ignored.
 */
export function parseDenylistPatterns(b64?: string): RegExp[] {
  const decoded = decodeBase64Utf8(b64);
  const trimmed = decoded.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const compiled: RegExp[] = [];
        for (const item of parsed) {
          if (typeof item !== "string") continue;
          const regex = safeCompileRegex(item);
          if (regex) compiled.push(regex);
        }
        return compiled;
      }
    } catch {
      // Fall through to newline-separated pattern parsing (e.g. lines starting with character class `[...`)
    }
  }

  const compiled: RegExp[] = [];
  for (const line of decoded.split(/\r?\n/)) {
    const regex = safeCompileRegex(line);
    if (regex) compiled.push(regex);
  }
  return compiled;
}

/**
 * Evaluates candidate text fields against compiled `CONTENT_DENYLIST_B64` patterns.
 */
export function checkContentPolicy(
  texts: Array<string | undefined | null>,
  b64?: string
): ContentPolicyCheckResult {
  const patterns = parseDenylistPatterns(b64);
  if (patterns.length === 0) {
    return { allowed: true, matchedPatterns: [] };
  }

  const matchedSet = new Set<string>();
  for (const text of texts) {
    if (text == null || text.length === 0) continue;
    for (const regex of patterns) {
      regex.lastIndex = 0;
      if (regex.test(text)) {
        matchedSet.add(regex.source);
      }
    }
  }

  if (matchedSet.size === 0) {
    return { allowed: true, matchedPatterns: [] };
  }

  const matchedPatterns = Array.from(matchedSet);
  return {
    allowed: false,
    matchedPatterns,
    reason: GENERIC_CONTENT_POLICY_MESSAGE
  };
}

/**
 * Throws `ContentPolicyError` if any candidate text matches configured denylist patterns.
 */
export function assertContentAllowed(
  texts: Array<string | undefined | null>,
  b64?: string
): void {
  const result = checkContentPolicy(texts, b64);
  if (!result.allowed) {
    throw new ContentPolicyError(result.matchedPatterns, result.reason);
  }
}
