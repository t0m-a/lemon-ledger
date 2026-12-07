/**
 * Barrel exports for the Lemon Ledger v0.4 Hybrid Cloud-to-LAN Federation module.
 */

export {
  ARCHIVE_D1_SCHEMA_STATEMENTS,
  buildArchiveD1SchemaStatements,
  deriveArchiveVectorId,
  fuseArchiveHits,
  initArchiveD1Schema,
  queryFederatedArchive,
  type ArchiveHit,
  type ArchiveQueryParams,
  type ArchiveQueryResult,
  type FusedArchiveCandidate
} from "./archive";

export {
  hasArchiveDbBinding,
  hasArchiveVectorBinding,
  isFederationEnabled,
  loadFederationConfig,
  sanitizeSqlIdentifier,
  type FederationConfig
} from "./config";

export { handleFederationRoute, type FederationPskAuthorizer } from "./routes";

export {
  deriveSyncId,
  getFederationStatus,
  syncLocalBatchToLedger,
  type FederationStatusResult,
  type FederationSyncItem,
  type FederationSyncRequest,
  type FederationSyncResult,
  type FederationSyncTarget
} from "./sync";
