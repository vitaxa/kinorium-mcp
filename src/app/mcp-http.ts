import type { FastifyInstance } from "fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export interface McpHttpDependencies {
  publicBaseUrl: string;
  mcpResourceUrl: string;
  verifyToken(token: string): Promise<AuthInfo>;
  createServer(): McpServer;
}

export async function registerMcpHttpRoutes(app: FastifyInstance, deps: McpHttpDependencies): Promise<void> {
  const metadata = () => ({
    resource: deps.mcpResourceUrl,
    authorization_servers: [deps.publicBaseUrl],
    scopes_supported: ["kinorium:read", "kinorium:sync"],
    bearer_methods_supported: ["header"],
    resource_documentation: `${deps.publicBaseUrl}/admin`,
  });

  for (const path of protectedResourceMetadataPaths()) app.get(path, async () => metadata());

  await app.register(async (mcpApp) => {
    // ChatGPT currently probes remote MCP endpoints with a JSON body whose media
    // type is not always application/json. Keep this compatibility parser scoped
    // to /mcp, require valid JSON, and normalize the request before the MCP SDK's
    // own protocol validation runs.
    mcpApp.addContentTypeParser("*", { parseAs: "string" }, (request, body, done) => {
      try {
        const text = typeof body === "string" ? body : body.toString("utf8");
        done(null, text.length === 0 ? undefined : JSON.parse(text));
      } catch (error) {
        request.log.warn({ mediaType: request.headers["content-type"] }, "invalid JSON in MCP compatibility request");
        done(error as Error, undefined);
      }
    });

    mcpApp.route({
      method: ["GET", "POST", "DELETE"],
      url: "/mcp",
      onRequest: async (request) => {
        const token = bearerToken(request.headers.authorization);
        if (!token) return;
        try {
          const auth = await deps.verifyToken(token);
          (request.raw as typeof request.raw & { auth?: AuthInfo }).auth = auth;
        } catch (error) {
          const typed = error as Error & { code?: string };
          request.log.warn({
            authError: typed.code ?? typed.name,
            tokenLength: token.length,
            tokenSegments: token.split(".").length,
          }, "MCP access token rejected; continuing with tool-level OAuth");
        }
      },
      handler: async (request, reply) => {
        if (request.method === "POST" && !request.headers["content-type"]?.includes("application/json")) {
          request.log.info({ mediaType: request.headers["content-type"] ?? null }, "normalizing MCP request content type");
          normalizeHeader(request.raw, "content-type", "application/json");
        }
        const accept = request.headers.accept;
        if (request.method === "POST" && (!accept?.includes("application/json") || !accept.includes("text/event-stream"))) {
          request.log.info({ accept: accept ?? null }, "normalizing MCP request accept header");
          normalizeHeader(request.raw, "accept", "application/json, text/event-stream");
        }
        if (request.method === "POST" && request.body === undefined) {
          const auth = (request.raw as typeof request.raw & { auth?: AuthInfo }).auth;
          request.log.info({
            hasAuthorization: Boolean(request.headers.authorization),
            hasVerifiedAuth: Boolean(auth),
          }, "handling empty MCP connectivity probe");
          // ChatGPT performs this out-of-band liveness probe after OAuth without
          // attaching the newly issued token. It is not an MCP request and
          // exposes no protected data, so answer with an exact 200 OK.
          return reply.code(200).send();
        }

        const verifiedAuth = (request.raw as typeof request.raw & { auth?: AuthInfo }).auth;
        request.log.info({
          rpcMethods: rpcMethods(request.body),
          protocolVersion: request.headers["mcp-protocol-version"] ?? null,
          hasAuthorization: Boolean(request.headers.authorization),
          hasVerifiedAuth: Boolean(verifiedAuth),
        }, "handling MCP request");

        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        transport.onerror = (error) => {
          request.log.warn({
            mcpError: error instanceof Error ? error.message : String(error),
            rpcMethods: rpcMethods(request.body),
            protocolVersion: request.headers["mcp-protocol-version"] ?? null,
            hasAuthorization: Boolean(request.headers.authorization),
          }, "MCP transport rejected request");
        };
        const mcp = deps.createServer();
        await mcp.connect(transport);
        reply.hijack();
        try {
          await transport.handleRequest(
            request.raw as typeof request.raw & { auth?: AuthInfo },
            reply.raw,
            request.body,
          );
        } finally {
          await mcp.close();
        }
      },
    });
  });
}

function rpcMethods(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.flatMap((message) => {
    if (!message || typeof message !== "object" || !("method" in message)) return [];
    return typeof message.method === "string" ? [message.method] : [];
  });
}

function normalizeHeader(
  request: { headers: Record<string, string | string[] | undefined>; rawHeaders: string[] },
  name: string,
  value: string,
): void {
  request.headers[name] = value;
  const index = request.rawHeaders.findIndex((header) => header.toLowerCase() === name);
  if (index >= 0) request.rawHeaders[index + 1] = value;
  else request.rawHeaders.push(name, value);
}

export function protectedResourceMetadataPaths(): string[] {
  return [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/mcp/.well-known/oauth-protected-resource",
  ];
}

function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  return match?.[1];
}
