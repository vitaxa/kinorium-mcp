import type { Database } from "better-sqlite3";
import { clampLimit, decodeCursor, encodeCursor } from "../shared/pagination.js";

export interface LibraryFilters {
  query?: string;
  reviewQuery?: string;
  entityTypes?: string[];
  states?: Array<"watched" | "watchlist" | "rated" | "reviewed">;
  collectionIds?: string[];
  genres?: string[];
  countries?: string[];
  yearFrom?: number;
  yearTo?: number;
  ratingMin?: number;
  ratingMax?: number;
  watchedFrom?: string;
  watchedTo?: string;
}

export interface PageOptions {
  limit?: number;
  cursor?: string;
}

interface EntityRow {
  id: string;
  kinorium_id: string;
  entity_type: string;
  title: string;
  original_title: string | null;
  year_from: number | null;
  year_to: number | null;
  kinorium_url: string;
  poster_url: string | null;
  metadata_json: string;
  is_watched: number | null;
  is_watchlisted: number | null;
  user_rating: number | null;
  rating_at: string | null;
  last_watched_at: string | null;
}

export class LibraryRepository {
  constructor(private readonly sqlite: Database) {}

  getProfile(): Record<string, unknown> | undefined {
    return this.sqlite.prepare("SELECT * FROM profiles LIMIT 1").get() as Record<string, unknown> | undefined;
  }

  getSnapshotMeta(profileId: string) {
    const profile = this.sqlite.prepare(`
      SELECT last_successful_sync_at, connection_state, profile_url FROM profiles WHERE id=?
    `).get(profileId) as { last_successful_sync_at: string | null; connection_state: string; profile_url: string | null } | undefined;
    const active = this.sqlite.prepare(`
      SELECT id, status, mode FROM sync_jobs
      WHERE profile_id=? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1
    `).get(profileId) as { id: string; status: string; mode: string } | undefined;
    return {
      snapshot_at: profile?.last_successful_sync_at ?? null,
      sync_state: active?.status ?? profile?.connection_state ?? "not_ready",
      active_job_id: active?.id ?? null,
      source_urls: profile?.profile_url ? [profile.profile_url] : [],
    };
  }

  getProfileSummary(profileId: string) {
    const profile = this.sqlite.prepare("SELECT * FROM profiles WHERE id=?").get(profileId) as Record<string, unknown> | undefined;
    if (!profile) return undefined;
    const counts = this.sqlite.prepare(`
      SELECT
        count(*) AS library_count,
        sum(CASE WHEN is_watched=1 THEN 1 ELSE 0 END) AS watched_count,
        sum(CASE WHEN is_watchlisted=1 THEN 1 ELSE 0 END) AS watchlist_count,
        sum(CASE WHEN user_rating IS NOT NULL THEN 1 ELSE 0 END) AS rated_count,
        avg(user_rating) AS average_rating
      FROM user_media_state WHERE profile_id=?
    `).get(profileId) as Record<string, unknown>;
    const collectionCount = this.sqlite.prepare("SELECT count(*) AS count FROM collections WHERE profile_id=?").get(profileId) as { count: number };
    const diaryCount = this.sqlite.prepare("SELECT count(*) AS count FROM watch_events WHERE profile_id=?").get(profileId) as { count: number };
    const reviewCount = this.sqlite.prepare("SELECT count(*) AS count FROM reviews WHERE profile_id=?").get(profileId) as { count: number };
    const recent = this.sqlite.prepare(`
      SELECT e.id, e.title, e.year_from, e.kinorium_url, w.watched_at
      FROM watch_events w JOIN catalog_entities e ON e.id=w.entity_id
      WHERE w.profile_id=? ORDER BY w.watched_at DESC LIMIT 5
    `).all(profileId);
    return {
      profile: {
        display_name: profile.display_name,
        profile_url: profile.profile_url,
        connection_state: profile.connection_state,
      },
      ...counts,
      collection_count: collectionCount.count,
      diary_count: diaryCount.count,
      review_count: reviewCount.count,
      recent,
      next_cursor: null,
      ...this.getSnapshotMeta(profileId),
    };
  }

  search(profileId: string, filters: LibraryFilters, options: PageOptions & { sort?: string }) {
    const limit = clampLimit(options.limit);
    const offset = decodeCursor(options.cursor);
    const conditions = ["s.profile_id = ?"];
    const params: unknown[] = [profileId];
    const joins = ["JOIN user_media_state s ON s.entity_id=e.id"];

    if (filters.query) joins.push("JOIN catalog_entities_fts fts ON fts.rowid=e.rowid");
    appendEntityFilters(conditions, params, filters, Boolean(filters.query));

    const orderBy = sortSql(options.sort, Boolean(filters.query));
    const rows = this.sqlite.prepare(`
      SELECT DISTINCT e.*, s.is_watched, s.is_watchlisted, s.user_rating, s.rating_at,
        (SELECT max(w.watched_at) FROM watch_events w WHERE w.profile_id=s.profile_id AND w.entity_id=e.id) AS last_watched_at
      FROM catalog_entities e ${joins.join(" ")}
      WHERE ${conditions.join(" AND ")}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?
    `).all(...params, limit + 1, offset) as EntityRow[];
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map(entitySummary);
    return {
      items,
      next_cursor: hasMore ? encodeCursor(offset + limit) : null,
      ...this.getSnapshotMeta(profileId),
    };
  }

  getCatalogItem(profileId: string, id: string) {
    const row = this.sqlite.prepare(`
      SELECT e.*, md.*, s.is_watched, s.is_watchlisted, s.user_rating, s.rating_at, s.watchlist_added_at
      FROM catalog_entities e
      LEFT JOIN media_details md ON md.entity_id=e.id
      LEFT JOIN user_media_state s ON s.entity_id=e.id AND s.profile_id=?
      WHERE e.id=? OR e.kinorium_id=?
      LIMIT 1
    `).get(profileId, id, id) as (EntityRow & Record<string, unknown>) | undefined;
    if (!row) return undefined;
    const entityId = row.id;
    const genres = this.sqlite.prepare(`SELECT g.name FROM genres g JOIN entity_genres eg ON eg.lookup_id=g.id WHERE eg.entity_id=? ORDER BY g.name`).all(entityId);
    const countries = this.sqlite.prepare(`SELECT c.name FROM countries c JOIN entity_countries ec ON ec.lookup_id=c.id WHERE ec.entity_id=? ORDER BY c.name`).all(entityId);
    const watches = this.sqlite.prepare(`SELECT watched_at, sequence_number, note FROM watch_events WHERE profile_id=? AND entity_id=? ORDER BY watched_at DESC`).all(profileId, entityId);
    const review = this.sqlite.prepare(`SELECT body, published_at, kinorium_url FROM reviews WHERE profile_id=? AND entity_id=?`).get(profileId, entityId);
    const collections = this.sqlite.prepare(`
      SELECT c.id, c.name, c.kinorium_url FROM collections c
      JOIN collection_items ci ON ci.collection_id=c.id
      WHERE c.profile_id=? AND ci.entity_id=? ORDER BY c.name
    `).all(profileId, entityId);
    const credits = this.sqlite.prepare(`
      SELECT role, person_kinorium_id, name, position
      FROM credits WHERE entity_id=? ORDER BY role, position
    `).all(entityId);
    const keywords = this.sqlite.prepare(`
      SELECT k.name FROM keywords k JOIN entity_keywords ek ON ek.lookup_id=k.id
      WHERE ek.entity_id=? ORDER BY k.name
    `).all(entityId);
    return {
      ...entitySummary(row),
      description: row.description ?? null,
      runtime_minutes: row.runtime_minutes ?? null,
      ratings: {
        user: row.user_rating ?? null,
        kinorium: row.kinorium_rating ?? null,
        imdb: row.imdb_rating ?? null,
        critics: row.critics_rating ?? null,
      },
      age_rating: row.age_rating ?? null,
      original_languages: jsonStringArray(row.original_languages_json),
      genres: genres.map((item) => (item as { name: string }).name),
      countries: countries.map((item) => (item as { name: string }).name),
      credits,
      keywords: keywords.map((item) => (item as { name: string }).name),
      watches,
      review: review ?? null,
      collections,
      next_cursor: null,
      ...this.getSnapshotMeta(profileId),
    };
  }

  listCollections(profileId: string, options: PageOptions) {
    const limit = clampLimit(options.limit);
    const offset = decodeCursor(options.cursor);
    const rows = this.sqlite.prepare(`
      SELECT id, kinorium_id, name, description, kinorium_url, item_count, updated_at
      FROM collections WHERE profile_id=? ORDER BY name COLLATE NOCASE LIMIT ? OFFSET ?
    `).all(profileId, limit + 1, offset) as Record<string, unknown>[];
    const hasMore = rows.length > limit;
    return {
      items: rows.slice(0, limit),
      next_cursor: hasMore ? encodeCursor(offset + limit) : null,
      ...this.getSnapshotMeta(profileId),
    };
  }

  getCollectionItems(profileId: string, collectionId: string, filters: LibraryFilters, options: PageOptions) {
    const limit = clampLimit(options.limit);
    const offset = decodeCursor(options.cursor);
    const collection = this.sqlite.prepare(`SELECT id, name, kinorium_url, item_count FROM collections WHERE profile_id=? AND id=?`).get(profileId, collectionId);
    if (!collection) return undefined;
    const conditions = ["ci.collection_id=?"];
    const params: unknown[] = [collectionId];
    appendEntityFilters(conditions, params, filters);
    const rows = this.sqlite.prepare(`
      SELECT e.*, s.is_watched, s.is_watchlisted, s.user_rating, s.rating_at,
        (SELECT max(w.watched_at) FROM watch_events w WHERE w.profile_id=? AND w.entity_id=e.id) AS last_watched_at,
        ci.position, ci.added_at
      FROM collection_items ci JOIN catalog_entities e ON e.id=ci.entity_id
      LEFT JOIN user_media_state s ON s.entity_id=e.id AND s.profile_id=?
      WHERE ${conditions.join(" AND ")} ORDER BY coalesce(ci.position, 2147483647), e.title COLLATE NOCASE
      LIMIT ? OFFSET ?
    `).all(profileId, profileId, ...params, limit + 1, offset) as EntityRow[];
    const hasMore = rows.length > limit;
    return {
      collection,
      items: rows.slice(0, limit).map(entitySummary),
      next_cursor: hasMore ? encodeCursor(offset + limit) : null,
      ...this.getSnapshotMeta(profileId),
    };
  }

  getDiary(profileId: string, filters: LibraryFilters, options: PageOptions) {
    const limit = clampLimit(options.limit);
    const offset = decodeCursor(options.cursor);
    const conditions = ["w.profile_id=?"];
    const params: unknown[] = [profileId];
    if (filters.watchedFrom) { conditions.push("w.watched_at>=?"); params.push(filters.watchedFrom); }
    if (filters.watchedTo) { conditions.push("w.watched_at<=?"); params.push(filters.watchedTo); }
    appendEntityFilters(conditions, params, { ...filters, watchedFrom: undefined, watchedTo: undefined });
    const rows = this.sqlite.prepare(`
      SELECT w.id, w.watched_at, w.sequence_number, w.note,
        e.id AS entity_id, e.title, e.original_title, e.year_from, e.entity_type, e.kinorium_url, e.poster_url,
        s.user_rating
      FROM watch_events w JOIN catalog_entities e ON e.id=w.entity_id
      LEFT JOIN user_media_state s ON s.profile_id=w.profile_id AND s.entity_id=w.entity_id
      WHERE ${conditions.join(" AND ")} ORDER BY w.watched_at DESC, w.id DESC LIMIT ? OFFSET ?
    `).all(...params, limit + 1, offset) as Record<string, unknown>[];
    const hasMore = rows.length > limit;
    return {
      items: rows.slice(0, limit),
      next_cursor: hasMore ? encodeCursor(offset + limit) : null,
      ...this.getSnapshotMeta(profileId),
    };
  }

  analyze(profileId: string, groupBy: string, metric: string, filters: LibraryFilters, limitInput: number | undefined) {
    const limit = clampLimit(limitInput, 10);
    const dimensions: Record<string, { joins: string; value: string }> = {
      genre: { joins: "JOIN entity_genres eg ON eg.entity_id=e.id JOIN genres d ON d.id=eg.lookup_id", value: "d.name" },
      country: { joins: "JOIN entity_countries ec ON ec.entity_id=e.id JOIN countries d ON d.id=ec.lookup_id", value: "d.name" },
      year: { joins: "", value: "CAST(e.year_from AS TEXT)" },
      decade: { joins: "", value: "CAST((e.year_from/10)*10 AS TEXT) || 's'" },
      media_type: { joins: "", value: "e.entity_type" },
      rating: { joins: "", value: "CAST(s.user_rating AS TEXT)" },
      director: { joins: "JOIN credits d ON d.entity_id=e.id AND d.role='director'", value: "d.name" },
      writer: { joins: "JOIN credits d ON d.entity_id=e.id AND d.role='writer'", value: "d.name" },
      actor: { joins: "JOIN credits d ON d.entity_id=e.id AND d.role='actor'", value: "d.name" },
      keyword: { joins: "JOIN entity_keywords ek ON ek.entity_id=e.id JOIN keywords d ON d.id=ek.lookup_id", value: "d.name" },
      language: { joins: "JOIN media_details md_dim ON md_dim.entity_id=e.id JOIN json_each(md_dim.original_languages_json) d", value: "d.value" },
    };
    const selected = dimensions[groupBy];
    if (!selected) throw new Error("Unsupported group_by");
    const aggregate = metric === "average_rating" ? "avg(s.user_rating)" : "count(DISTINCT e.id)";
    const conditions = ["s.profile_id=?", `${selected.value} IS NOT NULL`];
    const params: unknown[] = [profileId];
    appendEntityFilters(conditions, params, filters);
    const rows = this.sqlite.prepare(`
      SELECT ${selected.value} AS dimension, ${aggregate} AS value, count(DISTINCT e.id) AS sample_size
      FROM user_media_state s JOIN catalog_entities e ON e.id=s.entity_id ${selected.joins}
      WHERE ${conditions.join(" AND ")}
      GROUP BY ${selected.value} ORDER BY value DESC LIMIT ?
    `).all(...params, limit);
    return { group_by: groupBy, metric, items: rows, next_cursor: null, ...this.getSnapshotMeta(profileId) };
  }
}

function appendEntityFilters(
  conditions: string[],
  params: unknown[],
  filters: LibraryFilters,
  ftsJoined = false,
): void {
  if (filters.query) {
    conditions.push(ftsJoined
      ? "catalog_entities_fts MATCH ?"
      : "e.rowid IN (SELECT rowid FROM catalog_entities_fts WHERE catalog_entities_fts MATCH ?)");
    params.push(ftsQuery(filters.query));
  }
  if (filters.reviewQuery) {
    conditions.push(`EXISTS (
      SELECT 1 FROM reviews r
      WHERE r.profile_id=s.profile_id AND r.entity_id=e.id
        AND r.rowid IN (SELECT rowid FROM reviews_fts WHERE reviews_fts MATCH ?)
    )`);
    params.push(ftsQuery(filters.reviewQuery));
  }
  addInFilter(conditions, params, "e.entity_type", filters.entityTypes);
  if (filters.states?.includes("watched")) conditions.push("s.is_watched=1");
  if (filters.states?.includes("watchlist")) conditions.push("s.is_watchlisted=1");
  if (filters.states?.includes("rated")) conditions.push("s.user_rating IS NOT NULL");
  if (filters.states?.includes("reviewed")) conditions.push("EXISTS (SELECT 1 FROM reviews r WHERE r.profile_id=s.profile_id AND r.entity_id=e.id)");
  if (filters.collectionIds?.length) {
    conditions.push(`EXISTS (SELECT 1 FROM collection_items cfi WHERE cfi.entity_id=e.id AND cfi.collection_id IN (${placeholders(filters.collectionIds.length)}))`);
    params.push(...filters.collectionIds);
  }
  if (filters.genres?.length) {
    conditions.push(`EXISTS (
      SELECT 1 FROM entity_genres eg JOIN genres g ON g.id=eg.lookup_id
      WHERE eg.entity_id=e.id AND lower(g.name) IN (${placeholders(filters.genres.length)})
    )`);
    params.push(...filters.genres.map((value) => value.toLowerCase()));
  }
  if (filters.countries?.length) {
    conditions.push(`EXISTS (
      SELECT 1 FROM entity_countries ec JOIN countries c ON c.id=ec.lookup_id
      WHERE ec.entity_id=e.id AND lower(c.name) IN (${placeholders(filters.countries.length)})
    )`);
    params.push(...filters.countries.map((value) => value.toLowerCase()));
  }
  addRange(conditions, params, "e.year_from", filters.yearFrom, filters.yearTo);
  addRange(conditions, params, "s.user_rating", filters.ratingMin, filters.ratingMax);
  if (filters.watchedFrom) {
    conditions.push("EXISTS (SELECT 1 FROM watch_events wf WHERE wf.profile_id=s.profile_id AND wf.entity_id=e.id AND wf.watched_at>=?)");
    params.push(filters.watchedFrom);
  }
  if (filters.watchedTo) {
    conditions.push("EXISTS (SELECT 1 FROM watch_events wt WHERE wt.profile_id=s.profile_id AND wt.entity_id=e.id AND wt.watched_at<=?)");
    params.push(filters.watchedTo);
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

function addInFilter(conditions: string[], params: unknown[], column: string, values: string[] | undefined): void {
  if (!values?.length) return;
  conditions.push(`${column} IN (${placeholders(values.length)})`);
  params.push(...values);
}

function addRange(conditions: string[], params: unknown[], column: string, min: number | undefined, max: number | undefined): void {
  if (min !== undefined) { conditions.push(`${column}>=?`); params.push(min); }
  if (max !== undefined) { conditions.push(`${column}<=?`); params.push(max); }
}

function ftsQuery(query: string): string {
  const terms = query.trim().split(/\s+/).filter(Boolean).map((term) => `"${term.replaceAll('"', '""')}"*`);
  if (!terms.length) throw new Error("Search query must not be empty");
  return terms.join(" AND ");
}

function sortSql(sort: string | undefined, hasQuery: boolean): string {
  if (hasQuery && (!sort || sort === "relevance")) return "bm25(catalog_entities_fts), e.title COLLATE NOCASE";
  switch (sort) {
    case "rating_desc": return "s.user_rating DESC NULLS LAST, e.title COLLATE NOCASE";
    case "watched_desc": return "last_watched_at DESC NULLS LAST, e.title COLLATE NOCASE";
    case "year_desc": return "e.year_from DESC NULLS LAST, e.title COLLATE NOCASE";
    case "title": return "e.title COLLATE NOCASE";
    default: return "coalesce(last_watched_at, s.rating_at, s.updated_at) DESC, e.title COLLATE NOCASE";
  }
}

function entitySummary(row: EntityRow) {
  return {
    id: row.id,
    kinorium_id: row.kinorium_id,
    entity_type: row.entity_type,
    title: row.title,
    original_title: row.original_title,
    year_from: row.year_from,
    year_to: row.year_to,
    kinorium_url: row.kinorium_url,
    poster_url: row.poster_url,
    personal: {
      watched: Boolean(row.is_watched),
      watchlisted: Boolean(row.is_watchlisted),
      rating: row.user_rating,
      rating_at: row.rating_at,
      last_watched_at: row.last_watched_at,
    },
  };
}

function jsonStringArray(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}
