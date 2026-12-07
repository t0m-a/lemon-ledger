export interface SyncChunkItem {
  id: string;
  relPath?: string;
  namespace?: string;
  title: string;
  content: string;
  summary?: string;
  sourceUri?: string;
  sourceType?: string;
  contentHash?: string;
  importance?: number;
  confidence?: number;
  metadata?: Record<string, unknown>;
}

export function sha256Hex(input: string): string;

export function chunkMarkdownDocument(
  relPath: string,
  markdown: string,
  options?: {
    source?: string;
    namespace?: string;
    maxChunkChars?: number;
    overlapChars?: number;
    sourceUriPrefix?: string;
  }
): SyncChunkItem[];

export function scanMarkdownDirectory(
  rootDir: string,
  options?: {
    source?: string;
    namespace?: string;
    maxChunkChars?: number;
    overlapChars?: number;
    extensions?: string[];
    ignoreDirs?: string[];
    maxFileBytes?: number;
  }
): SyncChunkItem[];

export function fetchQdrantScrollBatch(
  qdrantUrl: string,
  collection: string,
  options?: {
    limit?: number;
    offset?: unknown;
    source?: string;
    namespace?: string;
    allowInsecureHttp?: boolean;
    apiKey?: string;
    cfAccessClientId?: string;
    cfAccessClientSecret?: string;
    timeoutMs?: number;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  }
): Promise<{ items: SyncChunkItem[]; nextPageOffset: unknown }>;

export function scrollAllQdrantPoints(
  qdrantUrl: string,
  collection: string,
  options?: {
    limit?: number;
    maxPages?: number;
    source?: string;
    namespace?: string;
    allowInsecureHttp?: boolean;
    apiKey?: string;
    cfAccessClientId?: string;
    cfAccessClientSecret?: string;
    timeoutMs?: number;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  }
): Promise<{ items: SyncChunkItem[]; pages: number }>;

export function computeSyncDiff(
  currentItems: SyncChunkItem[],
  stateManifest?: Record<string, string>
): {
  added: SyncChunkItem[];
  updated: SyncChunkItem[];
  unchanged: SyncChunkItem[];
  removedIds: string[];
  nextManifest: Record<string, string>;
};

export function pushBatchToLemonLedger(
  endpointUrl: string,
  bearerToken: string,
  payload: {
    source?: string;
    target?: "ledger" | "archive" | "both";
    namespace?: string;
    items?: SyncChunkItem[];
    removedIds?: string[];
  },
  options?: {
    mode?: "federation" | "mcp";
    clientId?: string;
    maxRetries?: number;
    timeoutMs?: number;
    allowInsecureHttp?: boolean;
    cfAccessClientId?: string;
    cfAccessClientSecret?: string;
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  }
): Promise<{ ok: boolean; status: number; error?: string; failedIds?: string[]; data?: unknown }>;

export function runSyncCycle(
  config: Record<string, unknown>,
  flags?: { dryRun?: boolean; mode?: "federation" | "mcp"; target?: "ledger" | "archive" | "both" },
  runtimeOptions?: {
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
    silent?: boolean;
  }
): Promise<{
  added: SyncChunkItem[];
  updated: SyncChunkItem[];
  unchanged: SyncChunkItem[];
  removedIds: string[];
  nextManifest: Record<string, string>;
  committedManifest?: Record<string, string>;
}>;
