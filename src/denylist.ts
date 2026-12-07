/**
 * Opt-in content policy guard driven solely by `CONTENT_DENYLIST_B64`.
 * Contains zero hardcoded personal rules; when unset or empty, all content is allowed.
 */

import { isSafeRegexPattern } from "./config";

export const GENERIC_CONTENT_POLICY_MESSAGE = "Content blocked by configured denylist policy";
export const MAX_DENYLIST_SCAN_LENGTH = 65_536;
const MAX_DENYLIST_CACHE_ENTRIES = 32;

const denylistPatternCache = new Map<string, readonly RegExp[]>();

export function clearDenylistCache(): void {
  denylistPatternCache.clear();
}

export function getDenylistCacheSize(): number {
  return denylistPatternCache.size;
}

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

function compileDenylistPatternsCached(b64?: string): readonly RegExp[] {
  if (!b64) return [];

  const cached = denylistPatternCache.get(b64);
  if (cached) {
    return cached;
  }

  const decoded = decodeBase64Utf8(b64);
  const trimmed = decoded.trim();
  let compiled: RegExp[] = [];

  if (trimmed) {
    let parsedJsonArray = false;
    if (trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          parsedJsonArray = true;
          for (const item of parsed) {
            if (typeof item !== "string") continue;
            const regex = safeCompileRegex(item);
            if (regex) compiled.push(regex);
          }
        }
      } catch {
        // Fall through to newline-separated pattern parsing (e.g. lines starting with character class `[...`)
      }
    }

    if (!parsedJsonArray) {
      for (const line of decoded.split(/\r?\n/)) {
        const regex = safeCompileRegex(line);
        if (regex) compiled.push(regex);
      }
    }
  }

  if (denylistPatternCache.size >= MAX_DENYLIST_CACHE_ENTRIES) {
    const oldestKey = denylistPatternCache.keys().next().value;
    if (oldestKey !== undefined) {
      denylistPatternCache.delete(oldestKey);
    }
  }
  denylistPatternCache.set(b64, compiled);
  return compiled;
}

/**
 * Decodes and compiles regex patterns from `CONTENT_DENYLIST_B64` (cached per raw b64 value).
 * Supports a base64-encoded JSON array of pattern strings or newline-separated patterns.
 * Invalid base64 or malformed/unsafe individual regexes are safely ignored.
 */
export function parseDenylistPatterns(b64?: string): RegExp[] {
  return [...compileDenylistPatternsCached(b64)];
}

/**
 * Overlap window (in chars) between consecutive 64 KB denylist scan chunks so
 * patterns spanning a chunk boundary are still detected without unbounded regex input.
 */
const DENYLIST_CHUNK_OVERLAP = 512;

/**
 * Evaluates candidate text fields against compiled `CONTENT_DENYLIST_B64` patterns
 * using bounded 64 KB overlapping chunks so large payloads cannot bypass policy past 64 KB.
 */
export function checkContentPolicy(
  texts: Array<string | undefined | null>,
  b64?: string
): ContentPolicyCheckResult {
  const patterns = compileDenylistPatternsCached(b64);
  if (patterns.length === 0) {
    return { allowed: true, matchedPatterns: [] };
  }

  const step = Math.max(1, MAX_DENYLIST_SCAN_LENGTH - DENYLIST_CHUNK_OVERLAP);
  const matchedSet = new Set<string>();
  for (const text of texts) {
    if (text == null || text.length === 0) continue;
    for (let offset = 0; offset < text.length; offset += step) {
      const sample =
        text.length - offset > MAX_DENYLIST_SCAN_LENGTH
          ? text.slice(offset, offset + MAX_DENYLIST_SCAN_LENGTH)
          : text.slice(offset);
      for (const regex of patterns) {
        regex.lastIndex = 0;
        if (regex.test(sample)) {
          matchedSet.add(regex.source);
        }
      }
      if (offset + MAX_DENYLIST_SCAN_LENGTH >= text.length) {
        break;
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
