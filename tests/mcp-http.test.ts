import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerMcpHttpRoutes } from "../src/app/mcp-http.js";

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => { while (apps.length) await apps.pop()?.close(); });

async function testApp() {
  const app = Fastify();
  apps.push(app);
  await registerMcpHttpRoutes(app, {
    publicBaseUrl: "https://mcp.example",
    mcpResourceUrl: "https://mcp.example",
    verifyToken: async () => ({
      token: "test-token",
      clientId: "chatgpt",
      scopes: ["kinorium:read", "kinorium:sync"],
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    }),
    createServer: () => new McpServer({ name: "test", version: "1" }),
  });
  return app;
}

describe("MCP HTTP compatibility", () => {
  it("acknowledges an unauthenticated empty ChatGPT connectivity probe", async () => {
    const app = await testApp();
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        accept: "*/*",
        "content-type": "application/octet-stream",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
  });

  it("acknowledges an authenticated empty ChatGPT connectivity probe", async () => {
    const app = await testApp();
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        authorization: "Bearer test-token",
        accept: "*/*",
        "content-type": "application/octet-stream",
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe("");
  });

  it("allows unauthenticated MCP discovery before tool-level OAuth", async () => {
    const app = await testApp();
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        accept: "*/*",
        "content-type": "application/octet-stream",
      },
      payload: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "chatgpt-test", version: "1" },
        },
      }),
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"serverInfo":{"name":"test"');
  });

  it("accepts a valid JSON-RPC body from ChatGPT even when its media type is generic", async () => {
    const app = await testApp();
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        authorization: "Bearer test-token",
        accept: "application/json, text/event-stream",
        "content-type": "application/octet-stream",
      },
      payload: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "chatgpt-test", version: "1" },
        },
      }),
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"jsonrpc":"2.0"');
    expect(response.body).toContain('"id":1');
    expect(response.body).toContain('"serverInfo":{"name":"test"');
  });

  it("serves root and path-specific protected-resource metadata", async () => {
    const app = await testApp();
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/mcp/.well-known/oauth-protected-resource",
    ]) {
      const response = await app.inject({ method: "GET", url: path });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ resource: "https://mcp.example" });
    }
  });
});
