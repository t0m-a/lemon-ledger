/**
 * Cloudflare Worker entrypoint for Lemon Ledger v0.4.
 * Exposes Streamable HTTP MCP transport on POST /mcp, ledger health on GET /health,
 * the modular 4-tab Cognitive Dashboard on GET /dashboard, GET /mcp?ui=1, GET /favicon.ico,
 * and POST /mcp?noc=<action>, the opt-in OAuth 2.1 / OIDC connector module
 * (src/modules/oauth/), the opt-in Hybrid Cloud-to-LAN Federation module
 * (src/modules/federation/), plus an optional Cloudflare Queues batch consumer.
 */

import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { loadLedgerConfig, resolveClientId } from "./config";
import { registerLedgerTools } from "./mcp/tools";
import {
  handleDashboardActionRequest,
  handleDashboardLoginRequest,
  handleDashboardLogoutRequest,
  handleDashboardUiRequest,
  handleFaviconRequest
} from "./modules/dashboard";
import { handleFederationRoute, isFederationEnabled } from "./modules/federation";
import {
  authorizeRequest,
  handleCorsPreflight,
  handleOAuthRoute,
  loadOAuthConfig,
  withCorsHeaders
} from "./modules/oauth";
import type { AsyncJobQueueMessage, Env, LedgerServiceContract } from "./types";
import { LEDGER_SERVER_NAME, LEDGER_VERSION } from "./version";

export { LemonLedgerDO } from "./ledger-do";

function getLedgerStub(env: Env): LedgerServiceContract {
  const config = loadLedgerConfig(env);
  const id = env.LEDGER_DO.idFromName(config.instanceId);
  return env.LEDGER_DO.get(id) as unknown as LedgerServiceContract;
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

/**
 * Strict PSK-only authorizer for privileged administrative routes (e.g., Dashboard NOC actions).
 * OAuth tokens are never permitted to execute admin mutations.
 */
async function authorizePskOnly(request: Request, env: Env): Promise<Response | null> {
  const result = await authorizeRequest(request, env, { allowOAuth: false });
  return result.authorized ? null : (result.failureResponse ?? null);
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

  // Only return full internal ledger diagnostics when a valid Bearer token (PSK) is presented.
  // Unauthenticated GET /health returns minimal liveness with zero DO queries or data disclosure.
  const authFailure = await authorizePskOnly(request, env);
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

  const auth = await authorizeRequest(request, env, { allowOAuth: true });
  if (!auth.authorized && auth.failureResponse) {
    return auth.failureResponse;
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
    auth.mode === "oauth" ? (auth.clientId || "oauth-mcp-client") : "mcp-client"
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

    // Opt-in CORS preflight handling when OAuth or explicit OAUTH_ALLOWED_ORIGINS are configured
    const preflight = handleCorsPreflight(request, env);
    if (preflight) {
      return withSecurityHeaders(preflight);
    }

    if (pathname === "/favicon.ico") {
      return handleFaviconRequest();
    }

    if (pathname === "/robots.txt") {
      return withSecurityHeaders(
        new Response("User-agent: *\nDisallow: /\n", {
          status: 200,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "public, max-age=3600"
          }
        })
      );
    }

    if (pathname === "/auth/login") {
      return withSecurityHeaders(await handleDashboardLoginRequest(request, env));
    }

    if (pathname === "/auth/logout") {
      return withSecurityHeaders(handleDashboardLogoutRequest(request));
    }

    if (pathname === "/" || pathname === "/dashboard") {
      return await handleDashboardUiRequest(request, env);
    }

    if (pathname === "/health") {
      return withSecurityHeaders(await handleHealthRequest(request, env));
    }

    // Opt-in OAuth 2.1 / OIDC discovery, registration, authorize, callback, token, revoke & userinfo
    const oauthResponse = await handleOAuthRoute(request, env);
    if (oauthResponse) {
      return withSecurityHeaders(oauthResponse);
    }

    if (pathname === "/mcp") {
      if (request.method === "GET" && url.searchParams.get("ui") === "1") {
        return await handleDashboardUiRequest(request, env);
      }
      const nocAction = url.searchParams.get("noc")?.trim();
      if (nocAction) {
        return withSecurityHeaders(
          await handleDashboardActionRequest(
            request,
            env,
            getLedgerStub(env),
            authorizePskOnly,
            nocAction
          )
        );
      }
      const oauthConfig = loadOAuthConfig(env, request.url);
      const mcpRes = await handleMcpRequest(request, env);
      return withSecurityHeaders(withCorsHeaders(mcpRes, request, oauthConfig));
    }

    // Opt-in Hybrid Cloud-to-LAN Federation routes (zero DO stub work when unbound or non-federation path)
    if (pathname.startsWith("/federation/") && isFederationEnabled(env)) {
      const federationResponse = await handleFederationRoute(
        request,
        env,
        getLedgerStub(env),
        authorizePskOnly
      );
      if (federationResponse) {
        return withSecurityHeaders(federationResponse);
      }
    }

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
