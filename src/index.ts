/**
 * Cloudflare Worker entrypoint for Lemon Ledger v0.2.
 * Exposes Streamable HTTP MCP transport on POST /mcp, ledger health on GET /health,
 * the modular 4-tab Cognitive Dashboard on GET /dashboard, GET /mcp?ui=1, GET /favicon.ico,
 * and POST /mcp?noc=<action>, plus an optional Cloudflare Queues batch consumer.
 *
 * Reserved extension hooks for upcoming releases:
 * - [v0.3] Opt-in OAuth 2.1 / OIDC connector (`src/modules/oauth/`)
 * - [v0.4] Opt-in Hybrid Cloud-to-LAN Federation module (`src/modules/federation/`)
 */

import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { loadLedgerConfig, resolveClientId } from "./config";
import { registerLedgerTools } from "./mcp/tools";
import {
  handleDashboardActionRequest,
  handleDashboardUiRequest,
  handleFaviconRequest
} from "./modules/dashboard";
import type { AsyncJobQueueMessage, Env, LedgerServiceContract } from "./types";
import { LEDGER_SERVER_NAME, LEDGER_VERSION } from "./version";

export { LemonLedgerDO } from "./ledger-do";

function getLedgerStub(env: Env): LedgerServiceContract {
  const config = loadLedgerConfig(env);
  const id = env.LEDGER_DO.idFromName(config.instanceId);
  return env.LEDGER_DO.get(id) as unknown as LedgerServiceContract;
}

/**
 * Constant-time token verification using SHA-256 digest + full 32-byte XOR comparison.
 * Avoids leaking token length and works identically in Cloudflare Workers and Node 22.
 */
async function timingSafeTokenEqual(expected: string, actual: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [expectedDigest, actualDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(actual))
  ]);
  const expectedBytes = new Uint8Array(expectedDigest);
  const actualBytes = new Uint8Array(actualDigest);

  let diff = 0;
  for (let i = 0; i < expectedBytes.length; i++) {
    diff |= expectedBytes[i] ^ actualBytes[i];
  }
  return diff === 0;
}

function unauthorizedResponse(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized" },
      id: null
    },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": "Bearer"
      }
    }
  );
}

const MAX_MCP_REQUEST_BYTES = 2 * 1024 * 1024;

const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["Content-Security-Policy", "default-src 'none'"],
  ["Referrer-Policy", "no-referrer"]
];

function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of SECURITY_HEADERS) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function authMisconfiguredResponse(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32001, message: "Server authentication is not configured" },
      id: null
    },
    {
      status: 503
    }
  );
}

function payloadTooLargeResponse(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Request payload too large." },
      id: null
    },
    { status: 413 }
  );
}

async function authorizeBearerRequest(request: Request, env: Env): Promise<Response | null> {
  // [v0.3] Extension hook: opt-in OAuth 2.1 / OIDC token verification (`src/modules/oauth/`).
  const expectedToken = env.MCP_BEARER_TOKEN?.trim();
  if (!expectedToken) {
    return authMisconfiguredResponse();
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader) {
    return unauthorizedResponse();
  }

  const bearerMatch = authHeader.match(/^Bearer\s+(\S.*)$/i);
  const presentedToken = bearerMatch?.[1]?.trim();
  if (!presentedToken) {
    return unauthorizedResponse();
  }

  const valid = await timingSafeTokenEqual(expectedToken, presentedToken);
  if (!valid) {
    return unauthorizedResponse();
  }

  return null;
}

async function handleHealthRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") {
    return Response.json(
      { ok: false, error: "Method not allowed." },
      {
        status: 405,
        headers: {
          Allow: "GET"
        }
      }
    );
  }

  // Only return full internal ledger diagnostics when a valid Bearer token is presented.
  // Unauthenticated GET /health returns minimal liveness with zero DO queries or data disclosure.
  const authFailure = await authorizeBearerRequest(request, env);
  if (authFailure) {
    return Response.json(
      {
        ok: true,
        status: "healthy",
        version: LEDGER_VERSION
      },
      { status: 200 }
    );
  }

  const stub = getLedgerStub(env);
  const health = await stub.getLedgerHealth();
  return Response.json(
    {
      ok: true,
      status: "healthy",
      ...health
    },
    { status: 200 }
  );
}

async function handleMcpRequest(request: Request, env: Env): Promise<Response> {
  // [v0.3] Extension hook: CORS preflight (`OPTIONS /mcp`) and `Origin` allowlist for browser OAuth clients.
  if (request.method !== "POST") {
    return Response.json(
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null
      },
      {
        status: 405,
        headers: {
          Allow: "POST"
        }
      }
    );
  }

  const authFailure = await authorizeBearerRequest(request, env);
  if (authFailure) {
    return authFailure;
  }

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > MAX_MCP_REQUEST_BYTES) {
      return payloadTooLargeResponse();
    }
  }

  const bodyBuffer = await request.arrayBuffer();
  if (bodyBuffer.byteLength > MAX_MCP_REQUEST_BYTES) {
    return payloadTooLargeResponse();
  }
  const boundedRequest = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: bodyBuffer
  });

  const clientId = resolveClientId(
    undefined,
    request.headers.get("X-Ledger-Client-Id"),
    "mcp-client"
  );
  const stub = getLedgerStub(env);

  const server = new McpServer({
    name: LEDGER_SERVER_NAME,
    version: LEDGER_VERSION
  });
  registerLedgerTools(server, stub, clientId);

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(boundedRequest);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/favicon.ico") {
      return handleFaviconRequest();
    }

    if (pathname === "/dashboard") {
      return handleDashboardUiRequest(request, env);
    }

    if (pathname === "/health") {
      return withSecurityHeaders(await handleHealthRequest(request, env));
    }

    if (pathname === "/mcp") {
      if (request.method === "GET" && url.searchParams.get("ui") === "1") {
        return handleDashboardUiRequest(request, env);
      }
      const nocAction = url.searchParams.get("noc")?.trim();
      if (nocAction) {
        return withSecurityHeaders(
          await handleDashboardActionRequest(
            request,
            env,
            getLedgerStub(env),
            authorizeBearerRequest,
            nocAction
          )
        );
      }
      return withSecurityHeaders(await handleMcpRequest(request, env));
    }

    // [v0.3] Extension hook: OAuth 2.1 / OIDC discovery & token routes (`src/modules/oauth/`).
    // [v0.4] Extension hook: Hybrid Cloud-to-LAN Federation routes (`src/modules/federation/`).

    return withSecurityHeaders(
      Response.json(
        {
          ok: false,
          error: "Not Found"
        },
        { status: 404 }
      )
    );
  },

  async queue(
    batch: MessageBatch<AsyncJobQueueMessage>,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    const stub = getLedgerStub(env);

    for (const message of batch.messages) {
      try {
        await stub.processQueuedJob(message.body);
        message.ack();
      } catch {
        message.retry();
      }
    }
  }
} satisfies ExportedHandler<Env, AsyncJobQueueMessage>;
