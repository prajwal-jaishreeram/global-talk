import { createFileRoute } from "@tanstack/react-router";
import { resolveMcpApiKeyUserId } from "@/lib/mcp-keys.functions";
import { handleMcpJsonRpc } from "@/lib/mcp-server";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key, mcp-session-id, mcp-protocol-version",
};

function extractApiKey(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const xApiKey = request.headers.get("x-api-key")?.trim();
  return xApiKey || null;
}

function unauthorizedResponse(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32001, message: "Unauthorized: Missing or invalid Ring Ringa API key" },
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="ring-ringa-mcp"',
        ...CORS_HEADERS,
      },
    },
  );
}

function wantsOnlySse(request: Request): boolean {
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("text/event-stream") && !accept.includes("application/json");
}

function formatJsonRpcResponse(request: Request, body: unknown): Response {
  const serialized = JSON.stringify(body);
  if (wantsOnlySse(request)) {
    return new Response(`event: message\ndata: ${serialized}\n\n`, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        ...CORS_HEADERS,
      },
    });
  }
  return new Response(serialized, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
    },
  });
}

export const Route = createFileRoute("/api/mcp")({
  server: {
    handlers: {
      OPTIONS: async () =>
        new Response(null, { status: 204, headers: CORS_HEADERS }),

      GET: async ({ request }) => {
        const apiKey = extractApiKey(request);
        if (!apiKey) return unauthorizedResponse();
        const userId = await resolveMcpApiKeyUserId(apiKey);
        if (!userId) return unauthorizedResponse();

        // Stateless Streamable HTTP server: unsolicited GET SSE stream is not used.
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "POST, DELETE, OPTIONS", ...CORS_HEADERS },
        });
      },

      DELETE: async ({ request }) => {
        const apiKey = extractApiKey(request);
        if (!apiKey) return unauthorizedResponse();
        const userId = await resolveMcpApiKeyUserId(apiKey);
        if (!userId) return unauthorizedResponse();
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      },

      POST: async ({ request }) => {
        const apiKey = extractApiKey(request);
        if (!apiKey) return unauthorizedResponse();
        const userId = await resolveMcpApiKeyUserId(apiKey);
        if (!userId) return unauthorizedResponse();

        let payload: unknown;
        try {
          payload = await request.json();
        } catch {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: "Parse error: Invalid JSON" },
            }),
            {
              status: 400,
              headers: { "Content-Type": "application/json", ...CORS_HEADERS },
            },
          );
        }

        const origin = new URL(request.url).origin;

        if (Array.isArray(payload)) {
          const results = (
            await Promise.all(payload.map((item) => handleMcpJsonRpc(item, userId, origin)))
          ).filter((r): r is Record<string, unknown> => r !== null);

          if (results.length === 0) {
            return new Response(null, { status: 202, headers: CORS_HEADERS });
          }
          return formatJsonRpcResponse(request, results);
        }

        if (!payload || typeof payload !== "object") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Invalid Request" },
            }),
            {
              status: 400,
              headers: { "Content-Type": "application/json", ...CORS_HEADERS },
            },
          );
        }

        const result = await handleMcpJsonRpc(
          payload as Record<string, unknown>,
          userId,
          origin,
        );
        if (result === null) {
          return new Response(null, { status: 202, headers: CORS_HEADERS });
        }

        return formatJsonRpcResponse(request, result);
      },
    },
  },
});
