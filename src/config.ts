/**
 * Declarative tenant configuration loader and namespace/entity policy helpers.
 * Replaces hardcoded personal namespaces, routing regexes, and protected node lists
 * with runtime configuration loaded from env vars or JSON config.
 */

import type { Env } from "./types";

export interface NamespaceRoutingRule {
  namespace: string;
  pattern: string;
  flags?: string;
}

export interface ConsolidationConfig {
  hourUtc: number;
  halfLifeDays: number;
  maxEpisodicBatch: number;
}

export interface LedgerConfig {
  instanceId: string;
  ledgerName: string;
  defaultNamespace: string;
  namespaces: string[];
  routingRules: NamespaceRoutingRule[];
  protectedEntityPatterns: string[];
  consolidation: ConsolidationConfig;
}

export interface CompiledLedgerConfig extends LedgerConfig {
  namespaceSet: ReadonlySet<string>;
  compiledRoutingRules: Array<{ namespace: string; regex: RegExp }>;
  compiledProtectedPatterns: RegExp[];
}

export const DEFAULT_LEDGER_CONFIG: LedgerConfig = {
  instanceId: "primary-ledger",
  ledgerName: "Lemon Ledger",
  defaultNamespace: "global",
  namespaces: ["global", "work", "infra", "research", "personal"],
  routingRules: [],
  protectedEntityPatterns: [],
  consolidation: {
    hourUtc: 7,
    halfLifeDays: 30,
    maxEpisodicBatch: 100
  }
};

function safeParseJson<T>(raw: string | undefined): T | null {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const MAX_REGEX_PATTERN_LENGTH = 256;

const MAX_REGEX_INTERVAL_REPEAT = 64;

function readQuantifier(
  pattern: string,
  index: number
): {
  endIndex: number;
  isQuantified: boolean;
  isUnbounded: boolean;
  isNullable: boolean;
  maxRepeat: number;
} {
  const ch = pattern[index];
  if (ch === "*") {
    const lazy = pattern[index + 1] === "?" ? 1 : 0;
    return {
      endIndex: index + 1 + lazy,
      isQuantified: true,
      isUnbounded: true,
      isNullable: true,
      maxRepeat: Number.POSITIVE_INFINITY
    };
  }
  if (ch === "+") {
    const lazy = pattern[index + 1] === "?" ? 1 : 0;
    return {
      endIndex: index + 1 + lazy,
      isQuantified: true,
      isUnbounded: true,
      isNullable: false,
      maxRepeat: Number.POSITIVE_INFINITY
    };
  }
  if (ch === "?") {
    const lazy = pattern[index + 1] === "?" ? 1 : 0;
    return {
      endIndex: index + 1 + lazy,
      isQuantified: true,
      isUnbounded: false,
      isNullable: true,
      maxRepeat: 1
    };
  }
  if (ch === "{") {
    const match = pattern.slice(index).match(/^\{(\d+)(?:,(\d*))?\}/);
    if (match) {
      const min = Number(match[1]);
      const hasComma = match[0].includes(",");
      const maxStr = match[2];
      const isUnbounded = hasComma && maxStr === "";
      const maxRepeat = isUnbounded
        ? Number.POSITIVE_INFINITY
        : maxStr && maxStr.length > 0
          ? Math.max(min, Number(maxStr))
          : min;
      const isNullable = min === 0;
      const afterBrace = index + match[0].length;
      const lazy = pattern[afterBrace] === "?" ? 1 : 0;
      return {
        endIndex: afterBrace + lazy,
        isQuantified: true,
        isUnbounded,
        isNullable,
        maxRepeat
      };
    }
  }
  return {
    endIndex: index,
    isQuantified: false,
    isUnbounded: false,
    isNullable: false,
    maxRepeat: 1
  };
}

/**
 * Lightweight static ReDoS guard rejecting obvious catastrophic-backtracking constructs:
 * - Nested quantifiers such as `(a+)+`, `(a*)*`, `(\w+){2,}`
 * - Quantified alternations such as `(a|a)+`
 * - Adjacent/consecutive unbounded quantifiers (including across nullable atoms or zero-width assertions)
 *   such as `\w*\w*\w*$`, `.*.*.*x`, `\d+\d+`, `[a-z]+[a-z]+`
 * - Multiple unbounded dot-wildcards (`.*` / `.+`) in the same alternation branch
 * - Backreferences (`\1`-`\9`) and overly long patterns (> 256 chars)
 */
export function isSafeRegexPattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_REGEX_PATTERN_LENGTH) {
    return false;
  }
  // Reject backreferences (\1..\9)
  if (/\\[1-9]/.test(trimmed)) {
    return false;
  }
  // Reject directly adjacent quantifiers like ++, *+, {1,3}+
  if (/(?:[*+?]|{\d+,?\d*})\s*(?:[*+?]|{\d+,?\d*})/.test(trimmed)) {
    return false;
  }

  // Walk tokens & parentheses to catch both nested quantifiers and polynomial overlapping runs
  const stack: Array<{
    hasQuantifier: boolean;
    hasAlternation: boolean;
    prevUnbounded: boolean;
    dotWildcardCount: number;
  }> = [
    { hasQuantifier: false, hasAlternation: false, prevUnbounded: false, dotWildcardCount: 0 }
  ];

  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    const currentFrame = stack[stack.length - 1];

    // Group open
    if (ch === "(") {
      let nextIdx = i + 1;
      if (trimmed[nextIdx] === "?") {
        // Non-capturing/lookaround prefix: (?:, (?=, (?!, (?<=, (?<!
        if (trimmed[nextIdx + 1] === "<" && (trimmed[nextIdx + 2] === "=" || trimmed[nextIdx + 2] === "!")) {
          nextIdx += 3;
        } else if (trimmed[nextIdx + 1] === ":" || trimmed[nextIdx + 1] === "=" || trimmed[nextIdx + 1] === "!") {
          nextIdx += 2;
        }
      }
      stack.push({
        hasQuantifier: false,
        hasAlternation: false,
        prevUnbounded: false,
        dotWildcardCount: 0
      });
      i = nextIdx;
      continue;
    }

    // Alternation resets per-branch consecutive/dot-wildcard tracking
    if (ch === "|") {
      currentFrame.hasAlternation = true;
      currentFrame.prevUnbounded = false;
      currentFrame.dotWildcardCount = 0;
      i++;
      continue;
    }

    // Group close
    if (ch === ")") {
      if (stack.length <= 1) {
        i++;
        continue;
      }
      const group = stack.pop()!;
      const parent = stack[stack.length - 1];
      const q = readQuantifier(trimmed, i + 1);
      if (!q.isUnbounded && q.maxRepeat > MAX_REGEX_INTERVAL_REPEAT) {
        return false;
      }
      if (q.isQuantified && (q.isUnbounded || trimmed[i + 1] === "{")) {
        if (group.hasQuantifier || group.hasAlternation) {
          return false;
        }
      }
      if (q.isUnbounded) {
        if (parent.prevUnbounded) {
          return false;
        }
        parent.prevUnbounded = true;
      } else if (group.prevUnbounded) {
        if (parent.prevUnbounded) {
          return false;
        }
        parent.prevUnbounded = true;
      } else if (!q.isNullable) {
        parent.prevUnbounded = false;
      }
      if (group.dotWildcardCount > 0) {
        parent.dotWildcardCount += group.dotWildcardCount;
        if (parent.dotWildcardCount >= 2) {
          return false;
        }
      }
      if (group.hasQuantifier || q.isQuantified) {
        parent.hasQuantifier = true;
      }
      i = q.endIndex > i + 1 ? q.endIndex : i + 1;
      continue;
    }

    // Zero-width anchors do not break overlapping unbounded quantifier adjacency
    if (ch === "^" || ch === "$") {
      i++;
      continue;
    }

    // Determine end of single atom (escaped sequence, character class, dot, or literal)
    let atomEnd = i + 1;
    let isZeroWidth = false;
    let isDot = false;

    if (ch === "\\") {
      if (i + 1 >= trimmed.length) {
        i++;
        continue;
      }
      const esc = trimmed[i + 1];
      if (esc === "b" || esc === "B") {
        isZeroWidth = true;
      }
      atomEnd = i + 2;
    } else if (ch === "[") {
      let j = i + 1;
      while (j < trimmed.length) {
        if (trimmed[j] === "\\") {
          j += 2;
          continue;
        }
        if (trimmed[j] === "]") {
          j++;
          break;
        }
        j++;
      }
      atomEnd = j;
    } else if (ch === ".") {
      isDot = true;
    }

    if (isZeroWidth) {
      i = atomEnd;
      continue;
    }

    const q = readQuantifier(trimmed, atomEnd);
    if (!q.isUnbounded && q.maxRepeat > MAX_REGEX_INTERVAL_REPEAT) {
      return false;
    }
    if (q.isQuantified) {
      currentFrame.hasQuantifier = true;
    }
    if (q.isUnbounded) {
      if (currentFrame.prevUnbounded) {
        return false;
      }
      currentFrame.prevUnbounded = true;
      if (isDot) {
        currentFrame.dotWildcardCount++;
        if (currentFrame.dotWildcardCount >= 2) {
          return false;
        }
      }
    } else if (!q.isNullable) {
      currentFrame.prevUnbounded = false;
    }

    i = q.endIndex > atomEnd ? q.endIndex : atomEnd;
  }

  return true;
}

function safeCompileRegex(pattern: string, flags = "i"): RegExp | null {
  const trimmed = pattern.trim();
  if (!trimmed || !isSafeRegexPattern(trimmed)) return null;
  // Strip stateful global/sticky flags so repeated `.test()` calls never drift via lastIndex
  const statelessFlags = flags.replace(/[gy]/g, "");
  try {
    return new RegExp(trimmed, statelessFlags);
  } catch {
    return null;
  }
}

function parseList(raw: string | undefined): string[] | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const parsed = safeParseJson<unknown[]>(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v).trim()).filter(Boolean);
    }
  }
  return trimmed
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * Parses regex pattern lists without splitting on commas inside quantifiers like `{1,3}`.
 * Accepts a JSON string array or newline-separated patterns (with backward-compatible
 * comma splitting only when no regex brace quantifiers are present and no newlines exist).
 */
function parsePatternList(raw: string | undefined): string[] | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    const parsed = safeParseJson<unknown[]>(trimmed);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim())
        .filter(Boolean);
    }
  }
  if (/[\r\n]/.test(trimmed)) {
    return trimmed
      .split(/\r?\n/)
      .map((v) => v.trim())
      .filter(Boolean);
  }
  // If regex brace quantifier `{m,n}` is present, treat the whole value as a single pattern
  // instead of corrupting `{m,n}` by splitting on commas.
  if (/\{\d+,\d*\}/.test(trimmed)) {
    return [trimmed];
  }
  return trimmed
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Loads and compiles tenant configuration from Cloudflare Worker env bindings.
 * Priority: explicit env var overrides > LEDGER_CONFIG_JSON > DEFAULT_LEDGER_CONFIG.
 */
export function loadLedgerConfig(env: Partial<Env> = {}): CompiledLedgerConfig {
  const jsonOverrides = safeParseJson<Partial<LedgerConfig>>(env.LEDGER_CONFIG_JSON) ?? {};

  const instanceId =
    nonEmptyString(env.LEDGER_INSTANCE_ID) ??
    nonEmptyString(jsonOverrides.instanceId) ??
    DEFAULT_LEDGER_CONFIG.instanceId;

  const ledgerName =
    nonEmptyString(env.LEDGER_NAME) ??
    nonEmptyString(jsonOverrides.ledgerName) ??
    DEFAULT_LEDGER_CONFIG.ledgerName;

  const defaultNamespace = (
    nonEmptyString(env.DEFAULT_NAMESPACE) ??
    nonEmptyString(jsonOverrides.defaultNamespace) ??
    DEFAULT_LEDGER_CONFIG.defaultNamespace
  ).toLowerCase();

  const envNamespaces = parseList(env.ALLOWED_NAMESPACES);
  const rawNamespaces =
    envNamespaces ??
    (Array.isArray(jsonOverrides.namespaces) && jsonOverrides.namespaces.length > 0
      ? jsonOverrides.namespaces
      : DEFAULT_LEDGER_CONFIG.namespaces);

  const normalizedNamespaces = Array.from(
    new Set(
      [defaultNamespace, ...rawNamespaces]
        .map((ns) => String(ns).trim().toLowerCase())
        .filter(Boolean)
    )
  );
  const namespaceSet = new Set(normalizedNamespaces);

  const envRoutingRules = safeParseJson<NamespaceRoutingRule[]>(env.NAMESPACE_ROUTING_JSON);
  const rawRoutingRules = Array.isArray(envRoutingRules)
    ? envRoutingRules
    : Array.isArray(jsonOverrides.routingRules)
      ? jsonOverrides.routingRules
      : DEFAULT_LEDGER_CONFIG.routingRules;

  const validRoutingRules: NamespaceRoutingRule[] = [];
  const compiledRoutingRules: Array<{ namespace: string; regex: RegExp }> = [];

  for (const rule of rawRoutingRules) {
    if (!rule || typeof rule.namespace !== "string" || typeof rule.pattern !== "string") continue;
    const targetNs = rule.namespace.trim().toLowerCase();
    if (!namespaceSet.has(targetNs)) continue;
    const statelessFlags = (rule.flags ?? "i").replace(/[gy]/g, "");
    const regex = safeCompileRegex(rule.pattern, statelessFlags);
    if (!regex) continue;
    validRoutingRules.push({
      namespace: targetNs,
      pattern: rule.pattern,
      flags: statelessFlags
    });
    compiledRoutingRules.push({ namespace: targetNs, regex });
  }

  const envProtected = parsePatternList(env.PROTECTED_ENTITY_PATTERNS);
  const rawProtectedPatterns =
    envProtected ??
    (Array.isArray(jsonOverrides.protectedEntityPatterns)
      ? jsonOverrides.protectedEntityPatterns
      : DEFAULT_LEDGER_CONFIG.protectedEntityPatterns);

  const protectedEntityPatterns: string[] = [];
  const compiledProtectedPatterns: RegExp[] = [];
  for (const pattern of rawProtectedPatterns) {
    if (typeof pattern !== "string") continue;
    const regex = safeCompileRegex(pattern, "i");
    if (!regex) continue;
    protectedEntityPatterns.push(pattern);
    compiledProtectedPatterns.push(regex);
  }

  const jsonCons = jsonOverrides.consolidation;
  const rawHourUtc = nonEmptyString(env.CONSOLIDATION_HOUR_UTC);
  const hourUtc = clampInt(
    rawHourUtc !== undefined
      ? Number(rawHourUtc)
      : (jsonCons?.hourUtc ?? DEFAULT_LEDGER_CONFIG.consolidation.hourUtc),
    0,
    23,
    DEFAULT_LEDGER_CONFIG.consolidation.hourUtc
  );

  const rawHalfLifeDays = nonEmptyString(env.DECAY_HALF_LIFE_DAYS);
  const halfLifeDays = clampInt(
    rawHalfLifeDays !== undefined
      ? Number(rawHalfLifeDays)
      : (jsonCons?.halfLifeDays ?? DEFAULT_LEDGER_CONFIG.consolidation.halfLifeDays),
    1,
    3650,
    DEFAULT_LEDGER_CONFIG.consolidation.halfLifeDays
  );

  const maxEpisodicBatch = clampInt(
    jsonCons?.maxEpisodicBatch ?? DEFAULT_LEDGER_CONFIG.consolidation.maxEpisodicBatch,
    1,
    1000,
    DEFAULT_LEDGER_CONFIG.consolidation.maxEpisodicBatch
  );

  return {
    instanceId,
    ledgerName,
    defaultNamespace,
    namespaces: normalizedNamespaces,
    routingRules: validRoutingRules,
    protectedEntityPatterns,
    consolidation: {
      hourUtc,
      halfLifeDays,
      maxEpisodicBatch
    },
    namespaceSet,
    compiledRoutingRules,
    compiledProtectedPatterns
  };
}

/**
 * Normalizes a requested namespace against configured tenant namespaces.
 */
export function normalizeNamespace(
  rawNamespace: string | undefined | null,
  config: CompiledLedgerConfig
): string {
  if (!rawNamespace) return config.defaultNamespace;
  const candidate = rawNamespace.trim().toLowerCase();
  if (config.namespaceSet.has(candidate)) {
    return candidate;
  }
  return config.defaultNamespace;
}

/**
 * Resolves the target namespace for incoming content using explicit valid override first
 * (including explicit defaultNamespace), then declarative regex routing rules, then defaultNamespace.
 */
export function inferNamespace(
  text: string,
  config: CompiledLedgerConfig,
  requestedNamespace?: string | null
): string {
  if (requestedNamespace) {
    const normalized = requestedNamespace.trim().toLowerCase();
    if (config.namespaceSet.has(normalized)) {
      return normalized;
    }
  }

  if (text && config.compiledRoutingRules.length > 0) {
    for (const rule of config.compiledRoutingRules) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(text)) {
        return rule.namespace;
      }
    }
  }

  return normalizeNamespace(requestedNamespace, config);
}

/**
 * Returns true if an entity slug matches any configured protected entity pattern.
 */
export function isProtectedEntity(entityId: string, config: CompiledLedgerConfig): boolean {
  if (!entityId || config.compiledProtectedPatterns.length === 0) {
    return false;
  }
  return config.compiledProtectedPatterns.some((regex) => {
    regex.lastIndex = 0;
    return regex.test(entityId);
  });
}

/**
 * Sanitizes client attribution from MCP tool arguments or X-Ledger-Client-Id headers.
 */
export function resolveClientId(
  explicitClientId?: string | null,
  headerClientId?: string | null,
  fallback = "mcp-client"
): string {
  const raw = (explicitClientId ?? headerClientId ?? "").trim();
  if (!raw) return fallback;
  const cleaned = raw.replace(/[^a-zA-Z0-9._:@/-]/g, "").slice(0, 64);
  return cleaned || fallback;
}
