import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { LibraryRepository, type LibraryFilters } from "../repositories/library-repository.js";
import {
  RecommendationRepository,
  type PreferenceFeatureKind,
  type RecommendationFilters,
} from "../repositories/recommendation-repository.js";
import { SyncJobRepository, type SyncMode } from "../repositories/sync-job-repository.js";
import { TargetedEnrichmentRepository } from "../repositories/targeted-enrichment-repository.js";

const peerEvidenceWaitMs = 30_000;

const pageSchema = {
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(50).optional(),
};

const filtersSchema = {
  query: z.string().min(1).optional(),
  review_query: z.string().min(1).optional(),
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

function toolOutputSchema<T extends z.ZodRawShape>(shape: T) {
  return z.looseObject(shape).partial();
}

const looseRecordSchema = z.looseObject({});
const nullableStringSchema = z.string().nullable();
const snapshotOutputShape = {
  snapshot_at: nullableStringSchema.optional(),
  sync_state: z.string().optional(),
  active_job_id: nullableStringSchema.optional(),
  source_urls: z.array(z.string()).optional(),
  next_cursor: nullableStringSchema.optional(),
};
const personalStateSchema = z.looseObject({
  watched: z.boolean(),
  watchlisted: z.boolean(),
  rating: z.number().nullable(),
  rating_at: nullableStringSchema.optional(),
  last_watched_at: nullableStringSchema.optional(),
});
const entitySummarySchema = z.looseObject({
  id: z.string(),
  kinorium_id: z.string(),
  entity_type: z.string(),
  title: z.string(),
  original_title: nullableStringSchema,
  year_from: z.number().nullable(),
  year_to: z.number().nullable(),
  kinorium_url: z.string(),
  poster_url: nullableStringSchema,
  personal: personalStateSchema,
});
const pagedItemsOutputSchema = toolOutputSchema({
  items: z.array(looseRecordSchema),
  ...snapshotOutputShape,
});
const recommendationItemSchema = z.looseObject({
  id: z.string(),
  kinorium_id: z.string(),
  entity_type: z.string(),
  title: z.string(),
  year_from: z.number().nullable(),
  kinorium_url: z.string(),
  personal: personalStateSchema,
  recommendation_score: z.number(),
  confidence: z.number(),
  score_is_predicted_rating: z.literal(false),
  kinorium_source: looseRecordSchema,
  similar_viewers: looseRecordSchema,
  content_affinity: looseRecordSchema,
  freshness: looseRecordSchema,
});

export interface McpDependencies {
  library: LibraryRepository;
  recommendations: RecommendationRepository;
  syncJobs: SyncJobRepository;
  targetedEnrichment: TargetedEnrichmentRepository;
  resourceMetadataUrl: string;
}

export function createMcpServer(deps: McpDependencies): McpServer {
  const server = new McpServer(
    { name: "kinorium-mcp", version: "0.1.0" },
    {
      instructions: "Use get_recommendations first for movie or series recommendations, and get_taste_profile when the rationale needs more personal context. For a specific film or series where similar-viewer evidence matters, call get_peer_rating_evidence and base the recommendation on peer_ratings only when status is available. The tool normally waits for collection to finish; if it exceptionally returns queued or running, retry it in the same response before making the recommendation. Do not recommend watched titles unless the user explicitly asks for a rewatch. Distinguish watchlist items from external Kinorium candidates, disclose low confidence or stale source timestamps, and never describe recommendation_score as a predicted user rating. All data is cached: include snapshot_at. Call sync_now only when the user explicitly asks to refresh Kinorium data.",
    },
  );

  server.registerTool("get_profile_summary", {
    title: "Get Kinorium profile summary",
    description: "Returns cached profile counts, recent watches, connection state, and snapshot freshness.",
    outputSchema: toolOutputSchema({
      profile: looseRecordSchema,
      library_count: z.number(),
      watched_count: z.number(),
      watchlist_count: z.number(),
      rated_count: z.number(),
      average_rating: z.number().nullable(),
      collection_count: z.number(),
      diary_count: z.number(),
      review_count: z.number(),
      recent: z.array(looseRecordSchema),
      recommendations: looseRecordSchema,
      recommendation_quality: looseRecordSchema,
      ...snapshotOutputShape,
    }),
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, (_extra) => withProfile(deps, "kinorium:read", _extra.authInfo, (profileId) => ({
    ...deps.library.getProfileSummary(profileId),
    recommendations: deps.recommendations.getFreshness(profileId),
    recommendation_quality: deps.recommendations.getQuality(profileId),
  })));

  server.registerTool("search_library", {
    title: "Search personal Kinorium library",
    description: "Searches only the local SQLite snapshot of the user's Kinorium library. Supports ratings, watchlist, watched, lists, genre, country, year, and date filters.",
    inputSchema: {
      ...filtersSchema,
      sort: z.enum(["relevance", "rating_desc", "watched_desc", "year_desc", "title"]).optional(),
      ...pageSchema,
    },
    outputSchema: toolOutputSchema({
      items: z.array(entitySummarySchema),
      ...snapshotOutputShape,
    }),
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
    outputSchema: toolOutputSchema({
      id: z.string(),
      kinorium_id: z.string(),
      entity_type: z.string(),
      title: z.string(),
      kinorium_url: z.string(),
      personal: personalStateSchema,
      ratings: looseRecordSchema,
      genres: z.array(z.string()),
      countries: z.array(z.string()),
      credits: z.array(looseRecordSchema),
      keywords: z.array(z.string()),
      watches: z.array(looseRecordSchema),
      review: looseRecordSchema.nullable(),
      collections: z.array(looseRecordSchema),
      recommendation_evidence: looseRecordSchema.nullable(),
      ...snapshotOutputShape,
    }),
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ id }, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => {
    const item = deps.library.getCatalogItem(profileId, id);
    if (!item) return undefined;
    return { ...item, recommendation_evidence: deps.recommendations.getEvidence(profileId, id) };
  }));

  server.registerTool("get_peer_rating_evidence", {
    title: "Get similar-viewer rating evidence for a title",
    description: "Returns a fresh anonymous aggregate of ratings from Kinorium similar viewers. A cache miss is queued and awaited for up to 30 seconds, so the normal response is immediately usable. There is no daily request cap; duplicate requests are coalesced and fresh results are reused for 14 days.",
    inputSchema: {
      title: z.string().min(1).max(300),
      year: z.number().int().min(1888).max(2100).optional(),
    },
    outputSchema: toolOutputSchema({
      status: z.enum(["available", "queued", "running", "completed", "failed"]),
      request: z.looseObject({
        title: z.string(),
        year: z.number().nullable(),
        queued_at: z.string(),
        completed_at: nullableStringSchema,
        error: nullableStringSchema,
        coalesced: z.boolean(),
        cached: z.boolean(),
      }),
      peer_ratings: looseRecordSchema.nullable(),
      processing: z.looseObject({
        waited_ms: z.number(),
        timed_out: z.boolean(),
        retry_after_seconds: z.number().nullable(),
      }),
      freshness_policy_days: z.number(),
      ...snapshotOutputShape,
    }),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ title, year }, extra) => withProfileAsync(deps, "kinorium:read", extra.authInfo, async (profileId) => {
    const queued = deps.targetedEnrichment.enqueue(profileId, title, year);
    const waited = queued.cached
      ? { request: queued.request, timedOut: false, waitedMs: 0 }
      : await deps.targetedEnrichment.waitForTerminal(profileId, title, year, peerEvidenceWaitMs);
    const request = waited.request;
    const evidence = request.status === "completed"
      ? deps.targetedEnrichment.getPeerEvidence(profileId, request.entity_id)
      : null;
    return {
      status: evidence ? "available" : request.status,
      request: {
        title: request.title,
        year: request.year,
        queued_at: request.requested_at,
        completed_at: request.completed_at,
        error: request.error_message,
        coalesced: queued.coalesced,
        cached: queued.cached,
      },
      peer_ratings: evidence,
      processing: {
        waited_ms: waited.waitedMs,
        timed_out: waited.timedOut,
        retry_after_seconds: waited.timedOut ? 2 : null,
      },
      freshness_policy_days: 14,
      next_cursor: null,
      ...deps.library.getSnapshotMeta(profileId),
    };
  }));

  server.registerTool("list_collections", {
    title: "List Kinorium collections",
    description: "Lists cached user-created Kinorium collections.",
    inputSchema: pageSchema,
    outputSchema: pagedItemsOutputSchema,
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, (input, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => deps.library.listCollections(profileId, input)));

  server.registerTool("get_collection_items", {
    title: "Get collection items",
    description: "Returns cached items from one Kinorium collection.",
    inputSchema: { collection_id: z.string().min(1), ...filtersSchema, ...pageSchema },
    outputSchema: toolOutputSchema({
      collection: looseRecordSchema,
      items: z.array(entitySummarySchema),
      ...snapshotOutputShape,
    }),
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
    outputSchema: pagedItemsOutputSchema,
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ from, to, cursor, limit, ...filters }, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => deps.library.getDiary(
    profileId,
    mapFilters({ ...filters, watched_from: from, watched_to: to }),
    { ...(cursor ? { cursor } : {}), ...(limit ? { limit } : {}) },
  )));

  server.registerTool("analyze_profile", {
    title: "Analyze Kinorium preferences",
    description: "Computes local SQLite aggregates and rating-centered preference scores by genre, country, period, media type, rating, creator, keyword, or language.",
    inputSchema: {
      group_by: z.enum([
        "genre", "country", "year", "decade", "media_type", "rating",
        "director", "writer", "actor", "keyword", "language",
      ]),
      metric: z.enum(["count", "average_rating", "preference_score"]).default("count"),
      ...filtersSchema,
      limit: z.number().int().min(1).max(50).optional(),
    },
    outputSchema: toolOutputSchema({
      group_by: z.string().optional(),
      metric: z.string().optional(),
      items: z.array(looseRecordSchema).optional(),
      error: z.string().optional(),
      message: z.string().optional(),
      supported: z.array(z.string()).optional(),
      ...snapshotOutputShape,
    }),
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ group_by, metric, limit, ...filters }, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) => {
    if (metric === "preference_score") {
      if (!isPreferenceFeature(group_by)) {
        return { error: "unsupported_preference_dimension", supported: preferenceFeatureKinds };
      }
      if (Object.values(filters).some((value) => value !== undefined)) {
        return {
          error: "preference_score_filters_not_supported",
          message: "Use get_taste_profile for the full rating-centered profile; filtered preference scores are not available.",
        };
      }
      return deps.recommendations.analyzePreference(profileId, group_by, limit);
    }
    return deps.library.analyze(profileId, group_by, metric, mapFilters(filters), limit);
  }));

  server.registerTool("get_taste_profile", {
    title: "Get Kinorium taste profile",
    description: "Builds a rating-centered taste profile with positive and negative features, recent change, anchors, and review excerpts. Unrated watches and watchlist entries are neutral.",
    inputSchema: { limit: z.number().int().min(1).max(50).optional() },
    outputSchema: toolOutputSchema({
      average_rating: z.number().nullable(),
      recent_average_rating: z.number().nullable(),
      rated_count: z.number(),
      reviewed_count: z.number(),
      positive_features: z.array(looseRecordSchema),
      negative_features: z.array(looseRecordSchema),
      positive_anchors: z.array(looseRecordSchema),
      negative_anchors: z.array(looseRecordSchema),
      methodology: looseRecordSchema,
      ...snapshotOutputShape,
    }),
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, ({ limit }, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) =>
    deps.recommendations.getTasteProfile(profileId, limit)));

  server.registerTool("get_recommendations", {
    title: "Get personalized Kinorium recommendations",
    description: "Returns cached external Kinorium candidates ranked by the Kinorium feed, anonymous similar-viewer ratings, personal content affinity, and diversity. Scores are relevance signals, not predicted user ratings.",
    inputSchema: {
      entity_types: z.array(z.enum(["movie", "series", "episode", "person", "other"])).optional(),
      genres: z.array(z.string()).optional(),
      countries: z.array(z.string()).optional(),
      year_from: z.number().int().optional(),
      year_to: z.number().int().optional(),
      runtime_max: z.number().int().positive().optional(),
      original_languages: z.array(z.string()).optional(),
      age_ratings: z.array(z.string()).optional(),
      include_watchlist: z.boolean().default(true),
      exclude_watched: z.boolean().default(true),
      discovery_level: z.enum(["safe", "balanced", "exploratory"]).default("balanced"),
      ...pageSchema,
    },
    outputSchema: toolOutputSchema({
      items: z.array(recommendationItemSchema),
      ranking: looseRecordSchema.optional(),
      message: z.string().optional(),
      recommendation_source: looseRecordSchema.nullable().optional(),
      detail_source: looseRecordSchema.nullable().optional(),
      current_snapshot: looseRecordSchema.nullable().optional(),
      next_cursor: nullableStringSchema,
    }),
    annotations: readAnnotations(),
    _meta: oauthSecurityMeta("kinorium:read"),
  }, (input, extra) => withProfile(deps, "kinorium:read", extra.authInfo, (profileId) =>
    deps.recommendations.getRecommendations(profileId, mapRecommendationFilters(input), {
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    })));

  server.registerTool("get_sync_status", {
    title: "Get Kinorium sync status",
    description: "Returns progress and errors for the latest or requested synchronization job without contacting Kinorium.",
    inputSchema: { job_id: z.string().optional() },
    outputSchema: toolOutputSchema({
      job: looseRecordSchema.nullable(),
      ...snapshotOutputShape,
    }),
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
    outputSchema: toolOutputSchema({
      job_id: z.string(),
      status: z.string(),
      mode: z.string(),
      coalesced: z.boolean(),
      ...snapshotOutputShape,
    }),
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
  if (typeof input.review_query === "string") mapped.reviewQuery = input.review_query;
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

function mapRecommendationFilters(input: Record<string, unknown>): RecommendationFilters {
  return {
    ...(Array.isArray(input.entity_types) ? { entityTypes: input.entity_types as string[] } : {}),
    ...(Array.isArray(input.genres) ? { genres: input.genres as string[] } : {}),
    ...(Array.isArray(input.countries) ? { countries: input.countries as string[] } : {}),
    ...(typeof input.year_from === "number" ? { yearFrom: input.year_from } : {}),
    ...(typeof input.year_to === "number" ? { yearTo: input.year_to } : {}),
    ...(typeof input.runtime_max === "number" ? { runtimeMax: input.runtime_max } : {}),
    ...(Array.isArray(input.original_languages) ? { originalLanguages: input.original_languages as string[] } : {}),
    ...(Array.isArray(input.age_ratings) ? { ageRatings: input.age_ratings as string[] } : {}),
    ...(typeof input.include_watchlist === "boolean" ? { includeWatchlist: input.include_watchlist } : {}),
    ...(typeof input.exclude_watched === "boolean" ? { excludeWatched: input.exclude_watched } : {}),
    ...(typeof input.discovery_level === "string" ? { discoveryLevel: input.discovery_level as RecommendationFilters["discoveryLevel"] } : {}),
  };
}

const preferenceFeatureKinds = [
  "genre", "country", "decade", "language", "director", "writer", "actor", "keyword",
] as const satisfies readonly PreferenceFeatureKind[];

function isPreferenceFeature(value: string): value is PreferenceFeatureKind {
  return (preferenceFeatureKinds as readonly string[]).includes(value);
}
