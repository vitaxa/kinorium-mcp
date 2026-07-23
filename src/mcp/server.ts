import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { LibraryRepository, type LibraryFilters } from "../repositories/library-repository.js";
import { SyncJobRepository, type SyncMode } from "../repositories/sync-job-repository.js";

const pageSchema = {
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(50).optional(),
};

const filtersSchema = {
  query: z.string().min(1).optional(),
  entity_types: z.array(z.enum(["movie", "series", "episode", "person", "other"])).optional(),
  states: z.array(z.enum(["watched", "watchlist", "rated", "reviewed"])).optional(),
  collection_ids: z.array(z.string()).optional(),
  genres: z.array(z.string()).optional(),
  countries: z.array(z.string()).optional(),
  year_from: z.number().int().optional(),
  year_to: z.number().int().optional(),
  rating_min: z.number().min(0).max(10).optional(),
  rating_max: z.number().min(0).max(10).optional(),
  watched_from: z.string().optional(),
  watched_to: z.string().optional(),
};

export interface McpDependencies {
  library: LibraryRepository;
  syncJobs: SyncJobRepository;
  resourceMetadataUrl: string;
}

export function createMcpServer(deps: McpDependencies): McpServer {
  const server = new McpServer(
    { name: "kinorium-mcp", version: "0.1.0" },
    {
      instructions: "Use read tools to answer questions about the user's cached Kinorium profile. Never imply the data is live: include snapshot_at. Call sync_now only when the user explicitly asks to refresh Kinorium data.",
    },
  );

  server.registerTool("get_profile_summary", {
    title: "Get Kinorium profile summary",
    description: "Returns cached profile counts, recent watches, connection state, and snapshot freshness.",
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, (_extra) => withProfile(deps, "kinorium:read", _extra.authInfo, (profileId) => deps.library.getProfileSummary(profileId)));

  server.registerTool("search_library", {
    title: "Search personal Kinorium library",
    description: "Searches only the local SQLite snapshot of the user's Kinorium library. Supports ratings, watchlist, watched, lists, genre, country, year, and date filters.",
    inputSchema: {
      ...filtersSchema,
      sort: z.enum(["relevance", "rating_desc", "watched_desc", "year_desc", "title"]).optional(),
      ...pageSchema,
    },
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, (input, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => deps.library.search(profileId, mapFilters(input), {
    ...(input.cursor ? { cursor: input.cursor } : {}),
    ...(input.limit ? { limit: input.limit } : {}),
    ...(input.sort ? { sort: input.sort } : {}),
  })));

  server.registerTool("get_catalog_item", {
    title: "Get cached Kinorium item",
    description: "Returns a cached movie, series, episode, or person with personal rating, watch history, review, and collection membership.",
    inputSchema: { id: z.string().min(1) },
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ id }, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => deps.library.getCatalogItem(profileId, id)));

  server.registerTool("list_collections", {
    title: "List Kinorium collections",
    description: "Lists cached user-created Kinorium collections.",
    inputSchema: pageSchema,
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, (input, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => deps.library.listCollections(profileId, input)));

  server.registerTool("get_collection_items", {
    title: "Get collection items",
    description: "Returns cached items from one Kinorium collection.",
    inputSchema: { collection_id: z.string().min(1), ...filtersSchema, ...pageSchema },
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ collection_id, cursor, limit, ...filters }, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => deps.library.getCollectionItems(
    profileId,
    collection_id,
    mapFilters(filters),
    { ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) },
  )));

  server.registerTool("get_diary", {
    title: "Get Kinorium diary",
    description: "Returns cached watch events and rewatches for an optional date range.",
    inputSchema: { from: z.string().optional(), to: z.string().optional(), ...filtersSchema, ...pageSchema },
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ from, to, cursor, limit, ...filters }, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => deps.library.getDiary(
    profileId,
    mapFilters({ ...filters, watched_from: from, watched_to: to }),
    { ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) },
  )));

  server.registerTool("analyze_profile", {
    title: "Analyze Kinorium preferences",
    description: "Computes local SQLite aggregates by genre, country, year, decade, media type, or personal rating.",
    inputSchema: {
      group_by: z.enum(["genre", "country", "year", "decade", "media_type", "rating"]),
      metric: z.enum(["count", "average_rating"]).default("count"),
      ...filtersSchema,
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ group_by, metric, limit, ...filters }, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => deps.library.analyze(
    profileId,
    group_by,
    metric,
    mapFilters(filters),
    limit,
  )));

  server.registerTool("get_sync_status", {
    title: "Get Kinorium sync status",
    description: "Returns progress and errors for the latest or requested synchronization job without contacting Kinorium.",
    inputSchema: { job_id: z.string().optional() },
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ job_id }, extra) => withProfileAsync(deps, "kinorium:read", extra.authInfo, async (profileId) => {
    const job = job_id ? await deps.syncJobs.get(job_id) : await deps.syncJobs.latest(profileId);
    return { job: job ?? null, next_cursor: null, ...deps.library.getSnapshotMeta(profileId) };
  }));

  server.registerTool("sync_now", {
    title: "Synchronize Kinorium now",
    description: "Queues an explicit Kinorium browser synchronization. Call only when the user asks to refresh data. Repeated active requests are coalesced.",
    inputSchema: { mode: z.enum(["incremental", "full_reconcile", "enrich_missing"]).default("incremental") },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    _meta: oauthSecurityMeta("kinorium:sync"),
  }, ({ mode }, extra) => withProfileAsync(deps, "kinorium:sync", extra.authInfo, async (profileId) => {
    const result = await deps.syncJobs.enqueue(profileId, mode as SyncMode, authSubject(extra.authInfo));
    return {
      job_id: result.job.id,
      status: result.job.status,
      mode: result.job.mode,
      coalesced: result.coalesced,
      next_cursor: null,
      ...deps.library.getSnapshotMeta(profileId),
    };
  }));

  installTopLevelSecuritySchemes(server);

  return server;
}

type InternalRequestHandler = (request: unknown, extra: unknown) => unknown | Promise<unknown>;

/**
 * MCP SDK 1.x serializes app-specific auth declarations only through `_meta`,
 * while current ChatGPT clients also require the documented top-level
 * `securitySchemes` field. Decorate the SDK's generated tools/list result so
 * both representations are present on the wire until the SDK exposes this
 * field directly.
 */
function installTopLevelSecuritySchemes(server: McpServer): void {
  const protocol = server.server as unknown as {
    _requestHandlers: Map<string, InternalRequestHandler>;
    setRequestHandler(schema: typeof ListToolsRequestSchema, handler: InternalRequestHandler): void;
  };
  const listTools = protocol._requestHandlers.get("tools/list");
  if (!listTools) throw new Error("MCP tools/list handler is not installed");

  protocol.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const result = await listTools(request, extra) as {
      tools: Array<Record<string, unknown> & { _meta?: Record<string, unknown> }>;
      [key: string]: unknown;
    };
    return {
      ...result,
      tools: result.tools.map((tool) => ({
        ...tool,
        securitySchemes: tool._meta?.securitySchemes,
      })),
    };
  });
}

function readAnnotations() {
  return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
}

function hasScope(auth: AuthInfo | undefined, scope: string): boolean {
  return Boolean(auth?.scopes.includes(scope));
}

function authSubject(auth: AuthInfo | undefined): string {
  return String(auth?.extra?.sub ?? "oauth-user");
}

function withProfile(
  deps: McpDependencies,
  scope: string,
  auth: AuthInfo | undefined,
  callback: (profileId: string) => unknown,
) {
  if (!hasScope(auth, scope)) return oauthRequired(deps.resourceMetadataUrl, scope);
  const profile = deps.library.getProfile() as { id?: string } | undefined;
  if (!profile?.id) return toolResult({ error: "not_ready", message: "Administrator account is not bootstrapped." }, true);
  const result = callback(profile.id);
  if (result === undefined) return toolResult({ error: "not_found" }, true);
  return toolResult(result);
}

async function withProfileAsync(
  deps: McpDependencies,
  scope: string,
  auth: AuthInfo | undefined,
  callback: (profileId: string) => Promise<unknown>,
) {
  if (!hasScope(auth, scope)) return oauthRequired(deps.resourceMetadataUrl, scope);
  const profile = deps.library.getProfile() as { id?: string } | undefined;
  if (!profile?.id) return toolResult({ error: "not_ready", message: "Administrator account is not bootstrapped." }, true);
  return toolResult(await callback(profile.id));
}

function oauthSecurityMeta(scope: string): Record<string, unknown> {
  // The current MCP TypeScript SDK exposes app-specific security declarations
  // through tool _meta. ChatGPT reads this compatibility mirror when deciding
  // whether a tool invocation must start OAuth.
  return { securitySchemes: [{ type: "oauth2", scopes: [scope] }] };
}

function oauthRequired(resourceMetadataUrl: string, scope: string) {
  const challenge = `Bearer resource_metadata="${resourceMetadataUrl}", scope="${scope}", error="insufficient_scope", error_description="Authorize Kinorium to use this tool"`;
  return {
    content: [{ type: "text" as const, text: "Kinorium authorization is required for this tool." }],
    structuredContent: { error: "authorization_required", required_scope: scope },
    isError: true,
    _meta: { "mcp/www_authenticate": [challenge] },
  };
}

function toolResult(value: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: asObject(value),
    ...(isError ? { isError: true } : {}),
  };
}

function asObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : { value };
}

function mapFilters(input: Record<string, unknown>): LibraryFilters {
  const mapped: LibraryFilters = {};
  if (typeof input.query === "string") mapped.query = input.query;
  if (Array.isArray(input.entity_types)) mapped.entityTypes = input.entity_types as string[];
  if (Array.isArray(input.states)) mapped.states = input.states as LibraryFilters["states"];
  if (Array.isArray(input.collection_ids)) mapped.collectionIds = input.collection_ids as string[];
  if (Array.isArray(input.genres)) mapped.genres = input.genres as string[];
  if (Array.isArray(input.countries)) mapped.countries = input.countries as string[];
  if (typeof input.year_from === "number") mapped.yearFrom = input.year_from;
  if (typeof input.year_to === "number") mapped.yearTo = input.year_to;
  if (typeof input.rating_min === "number") mapped.ratingMin = input.rating_min;
  if (typeof input.rating_max === "number") mapped.ratingMax = input.rating_max;
  if (typeof input.watched_from === "string") mapped.watchedFrom = input.watched_from;
  if (typeof input.watched_to === "string") mapped.watchedTo = input.watched_to;
  return mapped;
}
