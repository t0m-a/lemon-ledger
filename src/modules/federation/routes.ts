/**
 * Opt-in HTTP routes for the Lemon Ledger v0.4 Hybrid Cloud-to-LAN Federation module.
 *
 * Active ONLY when federation is enabled (ARCHIVE_DB, ARCHIVE_VECTOR_INDEX, or FEDERATION_ENABLED="true").
 * All endpoints enforce strict PSK Bearer authentication (never OAuth tokens).
 *
 * Routes:
 *   - GET  /federation/status
 *   - POST /federation/sync
 *   - POST /federation/archive/init
 */

import { resolveClientId } from "../../config";
import { ContentPolicyError, GENERIC_CONTENT_POLICY_MESSAGE } from "../../denylist";
import type { Env, LedgerServiceContract } from "../../types";
import { initArchiveD1Schema } from "./archive";
import { isFederationEnabled, loadFederationConfig } from "./config";
import {
  getFederationStatus,
  syncLocalBatchToLedger,
  type FederationSyncRequest
} from "./sync";

const MAX_FEDERATION_SYNC_BYTES = 2 * 1024 * 1024;

export type FederationPskAuthorizer = (request: Request, env: Env) => Promise<Response | null>;

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new RangeError("Request payload too large.");
    }
  }

  const reader = request.body?.getReader();
  if (!reader) {
    return {};
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new RangeError("Request payload too large.");
    }
    chunks.push(value);
  }

  if (totalBytes === 0) {
    return {};
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder().decode(merged);
  return JSON.parse(text);
}

/**
 * Handles opt-in `/federation/*` routes. Returns `null` when federation is disabled
 * or the pathname does not match a federation endpoint.
 */
export async function handleFederationRoute(
  request: Request,
  env: Env,
  stub: LedgerServiceContract,
  authorizePskOnly: FederationPskAuthorizer
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (!pathname.startsWith("/federation/")) {
    return null;
  }

  // Zero attack surface / zero extra routes when federation is disabled
  if (!isFederationEnabled(env)) {
    return null;
  }

  if (pathname === "/federation/status") {
    if (request.method !== "GET") {
      return Response.json(
        { ok: false, error: "Method not allowed." },
        { status: 405, headers: { Allow: "GET" } }
      );
    }
    const authFailure = await authorizePskOnly(request, env);
    if (authFailure) return authFailure;

    const status = await getFederationStatus(env);
    return Response.json({ ok: true, ...status }, { status: 200 });
  }

  if (pathname === "/federation/archive/init") {
    if (request.method !== "POST") {
      return Response.json(
        { ok: false, error: "Method not allowed." },
        { status: 405, headers: { Allow: "POST" } }
      );
    }
    const authFailure = await authorizePskOnly(request, env);
    if (authFailure) return authFailure;

    const config = loadFederationConfig(env);
    if (!config.archiveDbEnabled || !env.ARCHIVE_DB) {
      return Response.json(
        { ok: false, error: "ARCHIVE_DB (D1) binding is not configured." },
        { status: 400 }
      );
    }

    const result = await initArchiveD1Schema(env.ARCHIVE_DB, config);
    return Response.json({ ok: true, ...result }, { status: 200 });
  }

  if (pathname === "/federation/sync") {
    if (request.method !== "POST") {
      return Response.json(
        { ok: false, error: "Method not allowed." },
        { status: 405, headers: { Allow: "POST" } }
      );
    }
    const authFailure = await authorizePskOnly(request, env);
    if (authFailure) return authFailure;

    let body: unknown;
    try {
      body = await readBoundedJson(request, MAX_FEDERATION_SYNC_BYTES);
    } catch (err) {
      if (err instanceof RangeError) {
        return Response.json({ ok: false, error: "Request payload too large." }, { status: 413 });
      }
      return Response.json({ ok: false, error: "Invalid JSON payload." }, { status: 400 });
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ ok: false, error: "Request body must be a JSON object." }, { status: 400 });
    }

    const clientId = resolveClientId(
      undefined,
      request.headers.get("X-Ledger-Client-Id"),
      "lan-sync-daemon"
    );

    try {
      const result = await syncLocalBatchToLedger(
        stub,
        env,
        body as FederationSyncRequest,
        clientId
      );
      return Response.json(result, { status: 200 });
    } catch (err) {
      if (err instanceof ContentPolicyError) {
        return Response.json(
          { ok: false, error: GENERIC_CONTENT_POLICY_MESSAGE },
          { status: 422 }
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      return Response.json({ ok: false, error: message }, { status: 400 });
    }
  }

  return null;
}
