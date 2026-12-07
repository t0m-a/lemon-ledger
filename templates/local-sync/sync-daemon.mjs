#!/usr/bin/env node
/**
 * Lemon Ledger v0.4 — Generic Cloud-to-LAN Local Markdown & Vector Sync Daemon Template
 *
 * Zero-dependency Node.js 20+ ESM template for incrementally pushing local Markdown vaults,
 * documentation repositories, or local vector stores (such as Qdrant) into Lemon Ledger
 * over HTTPS or Cloudflare Zero-Trust tunnels.
 *
 * Usage:
 *   node templates/local-sync/sync-daemon.mjs --config ./sync.config.json --once
 *   node templates/local-sync/sync-daemon.mjs --config ./sync.config.json --watch --interval 900
 *   node templates/local-sync/sync-daemon.mjs --config ./sync.config.json --once --dry-run
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_EXTENSIONS = [".md", ".mdx", ".txt"];
const DEFAULT_IGNORE_DIRS = [
  ".git",
  ".obsidian",
  ".trash",
  ".wrangler",
  "node_modules",
  "dist",
  "build",
  "coverage"
];

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input ?? ""), "utf8").digest("hex");
}

function normalizeRelPath(filePath) {
  return String(filePath).replace(/\\/g, "/").replace(/^\/+/, "");
}

function validateEndpointUrl(rawUrl, allowInsecureHttp, label) {
  const parsedUrl = new URL(rawUrl);
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error(`Refusing embedded URL credentials in ${label} URL: ${parsedUrl.origin}`);
  }
  const isLocalhost =
    parsedUrl.hostname === "localhost" ||
    parsedUrl.hostname === "127.0.0.1" ||
    parsedUrl.hostname === "::1" ||
    parsedUrl.hostname === "[::1]";
  if (parsedUrl.protocol !== "https:" && !isLocalhost && !allowInsecureHttp) {
    throw new Error(
      `Refusing to send credentials over non-HTTPS ${label} URL: ${parsedUrl.origin}. Set allowInsecureHttp: true only for trusted local testing.`
    );
  }
  return parsedUrl;
}

/**
 * Splits a Markdown document into heading-aware chunks with deterministic IDs and content hashes.
 */
export function chunkMarkdownDocument(relPath, markdown, options = {}) {
  const cleanRelPath = normalizeRelPath(relPath);
  const rawMax = Number(options.maxChunkChars ?? 2400);
  const maxChunkChars = Number.isFinite(rawMax) ? Math.max(200, Math.trunc(rawMax)) : 2400;
  // F11: Clamp overlap strictly <= floor(maxChunkChars / 2) so cursor always advances meaningfully
  const maxAllowedOverlap = Math.min(400, Math.floor(maxChunkChars / 2));
  const rawOverlap = Number(options.overlapChars ?? 160);
  const overlapChars = Number.isFinite(rawOverlap)
    ? Math.max(0, Math.min(maxAllowedOverlap, Math.trunc(rawOverlap)))
    : Math.min(160, maxAllowedOverlap);
  const source = String(options.source ?? "markdown-vault").trim() || "markdown-vault";
  const namespace = options.namespace ? String(options.namespace).trim() : undefined;
  const baseUri = options.sourceUriPrefix
    ? String(options.sourceUriPrefix).replace(/\/+$/, "")
    : `vault://${source}`;

  const text = String(markdown ?? "").replace(/\r\n/g, "\n").trim();
  if (!text) return [];

  const fileStem = path.posix.basename(cleanRelPath, path.posix.extname(cleanRelPath));
  const lines = text.split("\n");

  /** @type {Array<{ heading: string; body: string }>} */
  const sections = [];
  let currentHeading = fileStem;
  let currentLines = [];

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,3})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      if (currentLines.join("\n").trim().length > 0) {
        sections.push({ heading: currentHeading, body: currentLines.join("\n").trim() });
      }
      currentHeading = headingMatch[2].trim() || fileStem;
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.join("\n").trim().length > 0) {
    sections.push({ heading: currentHeading, body: currentLines.join("\n").trim() });
  }

  const chunks = [];
  let partIndex = 0;

  for (const section of sections) {
    const body = section.body;
    if (body.length <= maxChunkChars) {
      partIndex++;
      const hash = sha256Hex(`${cleanRelPath}\n${section.heading}\n${body}`);
      const shortId = sha256Hex(`${source}:${cleanRelPath}#${partIndex}`).slice(0, 12);
      const title =
        section.heading === fileStem
          ? fileStem
          : `${fileStem} — ${section.heading}`;
      chunks.push({
        id: `${source}:${shortId}`,
        relPath: partIndex === 1 && sections.length === 1 ? cleanRelPath : `${cleanRelPath}#p${partIndex}`,
        namespace,
        title: title.slice(0, 200),
        content: body,
        summary:
          body.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 240) ||
          title.slice(0, 240),
        sourceUri: `${baseUri}/${cleanRelPath}#${shortId}`,
        sourceType: "markdown",
        contentHash: hash,
        metadata: {
          relPath: cleanRelPath,
          heading: section.heading,
          chunkIndex: partIndex
        }
      });
    } else {
      let cursor = 0;
      let subPart = 0;
      const step = Math.max(1, maxChunkChars - overlapChars);
      while (cursor < body.length) {
        subPart++;
        partIndex++;
        const slice = body.slice(cursor, cursor + maxChunkChars).trim();
        if (slice) {
          const hash = sha256Hex(`${cleanRelPath}\n${section.heading}\n${slice}`);
          const shortId = sha256Hex(`${source}:${cleanRelPath}#${partIndex}`).slice(0, 12);
          const title = `${fileStem} — ${section.heading} (Part ${subPart})`;
          chunks.push({
            id: `${source}:${shortId}`,
            relPath: `${cleanRelPath}#p${partIndex}`,
            namespace,
            title: title.slice(0, 200),
            content: slice,
            summary:
              slice.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 240) ||
              title.slice(0, 240),
            sourceUri: `${baseUri}/${cleanRelPath}#${shortId}`,
            sourceType: "markdown",
            contentHash: hash,
            metadata: {
              relPath: cleanRelPath,
              heading: section.heading,
              chunkIndex: partIndex,
              part: subPart
            }
          });
        }
        if (cursor + maxChunkChars >= body.length) break;
        cursor += step;
      }
    }
  }

  return chunks;
}

/**
 * Recursively scans a local directory for Markdown/text documents and returns chunked sync items.
 */
export function scanMarkdownDirectory(rootDir, options = {}) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`Markdown root directory does not exist: ${absRoot}`);
  }

  const extensions = new Set(
    (options.extensions ?? DEFAULT_EXTENSIONS).map((ext) => String(ext).toLowerCase())
  );
  const ignoreDirs = new Set(options.ignoreDirs ?? DEFAULT_IGNORE_DIRS);
  const maxFileBytes = Math.max(1024, Number(options.maxFileBytes ?? 512 * 1024));
  const items = [];

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!extensions.has(ext)) continue;
        const fullPath = path.join(dir, entry.name);
        const stat = fs.statSync(fullPath);
        if (stat.size === 0 || stat.size > maxFileBytes) continue;
        const relPath = normalizeRelPath(path.relative(absRoot, fullPath));
        const raw = fs.readFileSync(fullPath, "utf8");
        items.push(...chunkMarkdownDocument(relPath, raw, options));
      }
    }
  }

  walk(absRoot);
  return items;
}

/**
 * Scrolls a single page of points from a local or tunneled Qdrant collection via REST API
 * and maps them into Lemon Ledger FederationSyncItem payloads.
 */
export async function fetchQdrantScrollBatch(qdrantUrl, collection, options = {}) {
  // F9: Enforce HTTPS / localhost and disable credential-leaking redirects
  const parsedUrl = validateEndpointUrl(qdrantUrl, Boolean(options.allowInsecureHttp), "Qdrant");
  const baseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
  const limit = Math.min(256, Math.max(1, Number(options.limit ?? 64)));
  const namespace = options.namespace ? String(options.namespace).trim() : undefined;
  const fetchImpl = options.fetchImpl ?? fetch;

  const headers = {
    "Content-Type": "application/json"
  };
  if (options.apiKey) {
    headers["api-key"] = String(options.apiKey);
  }
  if (options.cfAccessClientId && options.cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = String(options.cfAccessClientId);
    headers["CF-Access-Client-Secret"] = String(options.cfAccessClientSecret);
  }

  const body = {
    limit,
    with_payload: true,
    with_vector: false,
    ...(options.offset !== undefined && options.offset !== null ? { offset: options.offset } : {})
  };

  const res = await fetchImpl(
    `${baseUrl}/collections/${encodeURIComponent(collection)}/points/scroll`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(Number(options.timeoutMs ?? 20_000))
    }
  );

  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Refusing redirect (${res.status}) on credentialed Qdrant request.`);
  }
  if (!res.ok) {
    throw new Error(`Qdrant scroll failed (${res.status} ${res.statusText})`);
  }

  const data = await res.json();
  const points = Array.isArray(data?.result?.points) ? data.result.points : [];
  const nextPageOffset =
    data?.result?.next_page_offset !== undefined ? data.result.next_page_offset : null;

  const items = [];
  for (const pt of points) {
    const payload = pt?.payload && typeof pt.payload === "object" ? pt.payload : {};
    const content = String(
      payload.content ?? payload.text ?? payload.chunk ?? payload.body ?? ""
    ).trim();
    if (!content) continue;

    const pointId = String(pt.id);
    const relPath = normalizeRelPath(
      String(payload.rel_path ?? payload.path ?? payload.source_path ?? `${collection}/${pointId}`)
    );
    const title = String(payload.title ?? payload.heading ?? relPath).trim().slice(0, 200);
    const summary =
      typeof payload.summary === "string" && payload.summary.trim()
        ? payload.summary.trim().slice(0, 240)
        : content.slice(0, 240);

    items.push({
      id: `qdrant_${pointId}`,
      relPath,
      namespace:
        typeof payload.namespace === "string" && payload.namespace.trim()
          ? payload.namespace.trim()
          : namespace,
      title,
      content,
      summary,
      sourceUri:
        typeof payload.source_uri === "string" && payload.source_uri.trim()
          ? payload.source_uri.trim()
          : `qdrant://${collection}/${relPath}#${pointId.slice(0, 8)}`,
      sourceType: "qdrant",
      contentHash: sha256Hex(`${title}\n${content}`),
      metadata: {
        qdrantCollection: collection,
        qdrantPointId: pointId,
        relPath
      }
    });
  }

  return { items, nextPageOffset };
}

/**
 * F10: Bounded Qdrant pagination helper that handles numeric offset `0` properly
 * and terminates safely on repeated/cyclic offsets or page-cap exhaustion.
 */
export async function scrollAllQdrantPoints(qdrantUrl, collection, options = {}) {
  const maxPages = Math.max(1, Math.min(10_000, Number(options.maxPages ?? 1000)));
  const allItems = [];
  const seenOffsets = new Set();
  let offset = null;
  let pages = 0;

  while (pages < maxPages) {
    pages++;
    const page = await fetchQdrantScrollBatch(qdrantUrl, collection, {
      ...options,
      offset
    });
    allItems.push(...page.items);

    const next = page.nextPageOffset;
    if (next === null || next === undefined) {
      break;
    }
    const offsetKey = `${typeof next}:${String(next)}`;
    if (seenOffsets.has(offsetKey)) {
      break;
    }
    seenOffsets.add(offsetKey);
    offset = next;
  }

  return { items: allItems, pages };
}

/**
 * Computes incremental sync diff against a persisted `{ [id]: contentHash }` manifest.
 */
export function computeSyncDiff(currentItems, stateManifest = {}) {
  const prev = stateManifest && typeof stateManifest === "object" ? stateManifest : {};
  const added = [];
  const updated = [];
  const unchanged = [];
  const nextManifest = {};
  const seenIds = new Set();

  for (const item of currentItems) {
    const hash = item.contentHash || sha256Hex(`${item.title}\n${item.content}`);
    seenIds.add(item.id);
    nextManifest[item.id] = hash;

    if (!(item.id in prev)) {
      added.push(item);
    } else if (prev[item.id] !== hash) {
      updated.push(item);
    } else {
      unchanged.push(item);
    }
  }

  const removedIds = Object.keys(prev).filter((id) => !seenIds.has(id));

  return {
    added,
    updated,
    unchanged,
    removedIds,
    nextManifest
  };
}

/**
 * Pushes a batch of synced items to Lemon Ledger (`POST /federation/sync` or `POST /mcp` fallback).
 */
export async function pushBatchToLemonLedger(endpointUrl, bearerToken, payload, options = {}) {
  const mode = options.mode === "mcp" ? "mcp" : "federation";
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = Math.max(0, Math.min(5, Number(options.maxRetries ?? 2)));
  const clientId = String(options.clientId ?? "lan-sync-daemon").trim();

  // F15: Never silently drop archive target when using MCP fallback mode
  if (mode === "mcp" && (payload?.target === "archive" || payload?.target === "both")) {
    throw new Error(
      `Cannot use mode="mcp" with target="${payload.target}". Use mode="federation" for Tier-2 archive targets.`
    );
  }

  const parsedUrl = validateEndpointUrl(endpointUrl, Boolean(options.allowInsecureHttp), "Lemon Ledger");
  const baseOrigin = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, "")}`;
  const targetUrl =
    mode === "mcp"
      ? baseOrigin.endsWith("/mcp")
        ? baseOrigin
        : `${baseOrigin}/mcp`
      : baseOrigin.endsWith("/federation/sync")
        ? baseOrigin
        : `${baseOrigin}/federation/sync`;

  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${bearerToken}`,
    "X-Ledger-Client-Id": clientId
  };
  if (mode === "mcp") {
    headers.Accept = "application/json, text/event-stream";
  }
  if (options.cfAccessClientId && options.cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = String(options.cfAccessClientId);
    headers["CF-Access-Client-Secret"] = String(options.cfAccessClientSecret);
  }

  const requestBody =
    mode === "mcp"
      ? {
          jsonrpc: "2.0",
          id: Date.now(),
          method: "tools/call",
          params: {
            name: "bulk_remember",
            arguments: {
              items: (payload.items ?? []).map((item) => ({
                id: item.id,
                namespace: item.namespace ?? payload.namespace,
                title: item.title,
                content: item.content,
                summary: item.summary,
                sourceUri: item.sourceUri,
                importance: item.importance ?? 0.65,
                confidence: item.confidence ?? 0.95,
                metadata: item.metadata
              })),
              clientId
            }
          }
        }
      : payload;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchImpl(targetUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
        redirect: "error",
        signal: AbortSignal.timeout(Number(options.timeoutMs ?? 30_000))
      });

      if (res.status >= 300 && res.status < 400) {
        return {
          ok: false,
          status: res.status,
          error: `Refusing redirect (${res.status}) on credentialed Lemon Ledger request.`
        };
      }

      const responseData = await res.json().catch(() => ({}));
      if (res.ok) {
        // F1: Inspect application-level partial failure on HTTP 200 responses
        if (mode === "federation" && responseData?.ok === false) {
          const failedIds = Array.isArray(responseData.failedIds)
            ? responseData.failedIds.map(String)
            : [];
          const firstErr =
            Array.isArray(responseData.errors) && responseData.errors.length > 0
              ? responseData.errors[0]?.error || "Partial sync failure"
              : "Partial sync failure";
          return {
            ok: false,
            status: res.status,
            error: firstErr,
            failedIds,
            data: responseData
          };
        }
        if (mode === "mcp") {
          if (responseData?.error || responseData?.result?.isError) {
            return {
              ok: false,
              status: res.status,
              error:
                responseData?.error?.message ||
                responseData?.result?.content?.[0]?.text ||
                "MCP bulk_remember failed",
              data: responseData
            };
          }
          const textPayload = responseData?.result?.content?.[0]?.text;
          if (typeof textPayload === "string") {
            try {
              const parsedBulk = JSON.parse(textPayload);
              if (Number(parsedBulk?.failed ?? 0) > 0) {
                const failedIds = [];
                for (const r of parsedBulk.results ?? []) {
                  if (!r.ok && payload.items?.[r.index]?.id) {
                    failedIds.push(payload.items[r.index].id);
                  }
                }
                return {
                  ok: false,
                  status: res.status,
                  error: `MCP bulk_remember had ${parsedBulk.failed} failed item(s)`,
                  failedIds,
                  data: responseData
                };
              }
            } catch {
              // Non-JSON text response; treat as ok
            }
          }
        }
        return { ok: true, status: res.status, failedIds: [], data: responseData };
      }

      // Do not retry 4xx client/auth/policy errors
      if (res.status >= 400 && res.status < 500) {
        return {
          ok: false,
          status: res.status,
          error: responseData?.error || `HTTP ${res.status}`,
          data: responseData
        };
      }

      lastError = new Error(`HTTP ${res.status}: ${responseData?.error || res.statusText}`);
    } catch (err) {
      lastError = err;
    }

    if (attempt < maxRetries) {
      const delayMs = 250 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function runSyncCycle(config, flags = {}, runtimeOptions = {}) {
  const stateFile = path.resolve(config.stateFile || "./.lemon-sync-state.json");
  let prevManifest = {};
  if (fs.existsSync(stateFile)) {
    try {
      prevManifest = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {
      prevManifest = {};
    }
  }

  let allItems = [];
  if (config.markdown?.enabled !== false && config.markdown?.rootDir) {
    allItems.push(
      ...scanMarkdownDirectory(config.markdown.rootDir, {
        source: config.source || "markdown-vault",
        namespace: config.namespace,
        maxChunkChars: config.markdown.maxChunkChars,
        overlapChars: config.markdown.overlapChars,
        extensions: config.markdown.extensions,
        ignoreDirs: config.markdown.ignoreDirs
      })
    );
  }

  if (config.qdrant?.enabled && config.qdrant?.url && config.qdrant?.collection) {
    const scrolled = await scrollAllQdrantPoints(config.qdrant.url, config.qdrant.collection, {
      limit: config.qdrant.batchSize ?? 64,
      maxPages: config.qdrant.maxPages ?? 1000,
      namespace: config.namespace,
      allowInsecureHttp: config.qdrant.allowInsecureHttp,
      apiKey: process.env.QDRANT_API_KEY || config.qdrant.apiKey,
      cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID || config.cfAccess?.clientId,
      cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET || config.cfAccess?.clientSecret,
      fetchImpl: runtimeOptions.fetchImpl
    });
    allItems.push(...scrolled.items);
  }

  const diff = computeSyncDiff(allItems, prevManifest);
  const toPush = [...diff.added, ...diff.updated];

  if (!runtimeOptions.silent) {
    console.log(
      `[lemon-sync] scanned=${allItems.length} added=${diff.added.length} updated=${diff.updated.length} unchanged=${diff.unchanged.length} removed=${diff.removedIds.length}`
    );
  }

  if (flags.dryRun) {
    if (!runtimeOptions.silent) {
      console.log("[lemon-sync] --dry-run enabled; skipping remote push and state file write.");
    }
    return diff;
  }

  const bearerToken = process.env.LEMON_LEDGER_TOKEN || config.ledger?.bearerToken || "";
  if (!bearerToken) {
    throw new Error(
      "Missing LEMON_LEDGER_TOKEN environment variable (or ledger.bearerToken in config)."
    );
  }

  const batchSize = Math.min(50, Math.max(1, Number(config.batchSize ?? 25)));
  const mode = flags.mode || config.ledger?.mode || "federation";
  const target = flags.target || config.ledger?.target || "ledger";

  if (mode === "mcp" && (target === "archive" || target === "both")) {
    throw new Error(
      `Cannot use mode="mcp" with target="${target}". Use mode="federation" for Tier-2 archive targets.`
    );
  }

  // F1: Incrementally commit ONLY confirmed-synced items and confirmed-removed IDs
  const committedManifest = { ...prevManifest };
  const batchErrors = [];

  for (let i = 0; i < toPush.length; i += batchSize) {
    const batch = toPush.slice(i, i + batchSize);
    const res = await pushBatchToLemonLedger(
      config.ledger.url,
      bearerToken,
      {
        source: config.source || "local-sync",
        target,
        namespace: config.namespace,
        items: batch
      },
      {
        mode,
        clientId: config.clientId || "lan-sync-daemon",
        allowInsecureHttp: config.ledger?.allowInsecureHttp,
        cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID || config.cfAccess?.clientId,
        cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET || config.cfAccess?.clientSecret,
        fetchImpl: runtimeOptions.fetchImpl
      }
    );

    if (res.ok) {
      for (const item of batch) {
        committedManifest[item.id] = diff.nextManifest[item.id];
      }
    } else {
      const failedSet = new Set(res.failedIds ?? []);
      if (failedSet.size > 0) {
        // Commit only the items in this batch that did NOT fail
        for (const item of batch) {
          if (!failedSet.has(item.id)) {
            committedManifest[item.id] = diff.nextManifest[item.id];
          }
        }
      }
      batchErrors.push(`Push batch failed (${res.status}): ${res.error}`);
    }
  }

  if (diff.removedIds.length > 0 && mode === "federation") {
    for (let i = 0; i < diff.removedIds.length; i += batchSize) {
      const removedBatch = diff.removedIds.slice(i, i + batchSize);
      const res = await pushBatchToLemonLedger(
        config.ledger.url,
        bearerToken,
        {
          source: config.source || "local-sync",
          target,
          namespace: config.namespace,
          items: [],
          removedIds: removedBatch
        },
        {
          mode,
          clientId: config.clientId || "lan-sync-daemon",
          allowInsecureHttp: config.ledger?.allowInsecureHttp,
          cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID || config.cfAccess?.clientId,
          cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET || config.cfAccess?.clientSecret,
          fetchImpl: runtimeOptions.fetchImpl
        }
      );

      if (res.ok) {
        for (const id of removedBatch) {
          delete committedManifest[id];
        }
      } else {
        const failedSet = new Set(res.failedIds ?? []);
        if (failedSet.size > 0) {
          for (const id of removedBatch) {
            if (!failedSet.has(id)) {
              delete committedManifest[id];
            }
          }
        }
        batchErrors.push(`Removal batch failed (${res.status}): ${res.error}`);
      }
    }
  }

  fs.writeFileSync(stateFile, JSON.stringify(committedManifest, null, 2), "utf8");

  if (batchErrors.length > 0) {
    throw new Error(batchErrors.join("; "));
  }
  return { ...diff, committedManifest };
}

function parseCliArgs(argv) {
  const flags = {
    configPath: "./sync.config.json",
    once: true,
    watch: false,
    intervalSeconds: 900,
    dryRun: false,
    mode: undefined,
    target: undefined
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config" && argv[i + 1]) flags.configPath = argv[++i];
    else if (arg === "--once") flags.once = true;
    else if (arg === "--watch") {
      flags.watch = true;
      flags.once = false;
    } else if (arg === "--interval" && argv[i + 1]) {
      flags.intervalSeconds = Math.max(30, Number(argv[++i]) || 900);
    } else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--mode" && argv[i + 1]) flags.mode = argv[++i];
    else if (arg === "--target" && argv[i + 1]) flags.target = argv[++i];
  }
  return flags;
}

const isMainModule =
  process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMainModule) {
  const flags = parseCliArgs(process.argv.slice(2));
  const configPath = path.resolve(flags.configPath);
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

  if (flags.watch) {
    const loop = async () => {
      try {
        await runSyncCycle(config, flags);
      } catch (err) {
        console.error("[lemon-sync] cycle error:", err instanceof Error ? err.message : err);
      }
    };
    await loop();
    setInterval(loop, flags.intervalSeconds * 1000);
  } else {
    await runSyncCycle(config, flags);
  }
}
