/**
 * Declarative configuration for the opt-in Lemon Ledger v0.4 Hybrid Cloud-to-LAN Federation module.
 *
 * Federation is strictly opt-in: when neither ARCHIVE_DB (D1), ARCHIVE_VECTOR_INDEX (Vectorize),
 * nor FEDERATION_ENABLED="true" is configured, Lemon Ledger incurs zero overhead, emits zero
 * warnings, and exposes zero extra HTTP routes.
 */

import type { Env } from "../../types";

const SAFE_SQL_IDENT_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

export interface FederationConfig {
  enabled: boolean;
  archiveDbEnabled: boolean;
  archiveVectorEnabled: boolean;
  pushEndpointEnabled: boolean;
  archiveEmbeddingModel: string;
  archiveFtsTable: string;
  archiveDocsTable: string;
  archiveWeightFts: number;
  archiveWeightVec: number;
  archiveMaxCandidates: number;
  archiveSnippetChars: number;
  archiveDefaultImportance: number;
  archiveDefaultConfidence: number;
  syncMaxBatchSize: number;
  syncDefaultNamespace: string;
}

function parseOptionalBool(raw: string | undefined): boolean | null {
  if (!raw || !raw.trim()) return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return null;
}

function clampNumber(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  return Math.trunc(clampNumber(raw, min, max, fallback));
}

export function sanitizeSqlIdentifier(raw: string | undefined, fallback: string): string {
  const candidate = raw?.trim();
  if (candidate && SAFE_SQL_IDENT_REGEX.test(candidate)) {
    return candidate;
  }
  return fallback;
}

export function hasArchiveDbBinding(env: Env): boolean {
  return Boolean(env.ARCHIVE_DB && typeof env.ARCHIVE_DB.prepare === "function");
}

export function hasArchiveVectorBinding(env: Env): boolean {
  return Boolean(env.ARCHIVE_VECTOR_INDEX && typeof env.ARCHIVE_VECTOR_INDEX.query === "function");
}

export function isFederationEnabled(env: Env): boolean {
  const explicit = parseOptionalBool(env.FEDERATION_ENABLED);
  if (explicit === false) {
    return false;
  }
  if (explicit === true) {
    return true;
  }
  return hasArchiveDbBinding(env) || hasArchiveVectorBinding(env);
}

export function loadFederationConfig(env: Env): FederationConfig {
  const explicit = parseOptionalBool(env.FEDERATION_ENABLED);
  const disabledExplicitly = explicit === false;
  const archiveDbEnabled = !disabledExplicitly && hasArchiveDbBinding(env);
  const archiveVectorEnabled = !disabledExplicitly && hasArchiveVectorBinding(env);
  const enabled = !disabledExplicitly && (explicit === true || archiveDbEnabled || archiveVectorEnabled);

  const primaryEmbedModel = env.EMBEDDING_MODEL?.trim() || "@cf/baai/bge-m3";
  const archiveEmbeddingModel = env.ARCHIVE_EMBEDDING_MODEL?.trim() || primaryEmbedModel;

  return {
    enabled,
    archiveDbEnabled,
    archiveVectorEnabled,
    pushEndpointEnabled: enabled,
    archiveEmbeddingModel,
    archiveFtsTable: sanitizeSqlIdentifier(env.ARCHIVE_FTS_TABLE, "archive_fts"),
    archiveDocsTable: sanitizeSqlIdentifier(env.ARCHIVE_DOCS_TABLE, "archive_docs"),
    archiveWeightFts: clampNumber(env.FEDERATION_ARCHIVE_FTS_WEIGHT, 0.1, 2.0, 0.95),
    archiveWeightVec: clampNumber(env.FEDERATION_ARCHIVE_VEC_WEIGHT, 0.1, 2.0, 1.0),
    archiveMaxCandidates: clampInt(env.FEDERATION_ARCHIVE_MAX_CANDIDATES, 1, 50, 15),
    archiveSnippetChars: clampInt(env.FEDERATION_ARCHIVE_SNIPPET_CHARS, 200, 4000, 1600),
    archiveDefaultImportance: 0.85,
    archiveDefaultConfidence: 0.95,
    syncMaxBatchSize: clampInt(env.FEDERATION_SYNC_MAX_BATCH, 1, 100, 50),
    syncDefaultNamespace: env.FEDERATION_SYNC_NAMESPACE?.trim() || ""
  };
}
