import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { LibraryRepository } from "../src/repositories/library-repository.js";
import { SyncJobRepository } from "../src/repositories/sync-job-repository.js";
import { temporaryDatabase } from "./helpers/database.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

describe("MCP contract", () => {
  it("advertises eight read tools and one explicit sync action with correct annotations", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const server = createMcpServer({
      library: new LibraryRepository(temporary.database.sqlite),
      syncJobs: new SyncJobRepository(temporary.database.db),
      resourceMetadataUrl: "https://mcp.example/.well-known/oauth-protected-resource/mcp",
    });
    const rawListTools = (server.server as unknown as {
      _requestHandlers: Map<string, (request: unknown, extra: unknown) => Promise<unknown>>;
    })._requestHandlers.get("tools/list");
    const rawTools = await rawListTools?.({ method: "tools/list", params: {} }, {}) as {
      tools: Array<{ name: string; securitySchemes?: unknown }>;
    };
    expect(rawTools.tools.find((tool) => tool.name === "get_profile_summary")?.securitySchemes).toEqual([
      { type: "oauth2", scopes: ["kinorium:read"] },
    ]);
    const client = new Client({ name: "test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = await client.listTools();
    expect(tools.tools).toHaveLength(9);
    expect(tools.tools.find((tool) => tool.name === "search_library")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.tools.find((tool) => tool.name === "sync_now")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.tools.find((tool) => tool.name === "get_profile_summary")?._meta).toMatchObject({
      securitySchemes: [{ type: "oauth2", scopes: ["kinorium:read"] }],
    });
    const unauthenticated = await client.callTool({ name: "get_profile_summary", arguments: {} });
    expect(unauthenticated).toMatchObject({
      isError: true,
      structuredContent: { error: "authorization_required", required_scope: "kinorium:read" },
      _meta: { "mcp/www_authenticate": [expect.stringContaining("insufficient_scope")] },
    });
    await client.close();
    await server.close();
  });
});
