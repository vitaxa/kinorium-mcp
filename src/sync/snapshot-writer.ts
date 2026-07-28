import type { Database } from "better-sqlite3";
import { newId } from "../shared/ids.js";
import type { ScrapedEntity, ScrapedRecommendation, SyncSnapshot } from "./types.js";

export class SnapshotWriter {
  constructor(private readonly sqlite: Database) {}

  apply(profileId: string, runId: string, snapshot: SyncSnapshot, fullReconcile: boolean): void {
    this.sqlite.transaction(() => {
      if (fullReconcile) {
        this.sqlite.prepare("DELETE FROM user_media_state WHERE profile_id=?").run(profileId);
        this.sqlite.prepare("DELETE FROM watch_events WHERE profile_id=?").run(profileId);
        this.sqlite.prepare("DELETE FROM reviews WHERE profile_id=?").run(profileId);
        this.sqlite.prepare("DELETE FROM collections WHERE profile_id=?").run(profileId);
      }

      const entityIds = new Map<string, string>();
      for (const entity of snapshot.entities.values()) {
        const id = upsertCatalogEntity(this.sqlite, entity);
        entityIds.set(entity.kinoriumId, id);
        this.sqlite.prepare(`
          INSERT INTO user_media_state(profile_id,entity_id,is_watched,is_watchlisted,user_rating,rating_at,last_seen_run_id,updated_at)
          VALUES (?,?,?,?,?,?,?,datetime('now'))
          ON CONFLICT(profile_id,entity_id) DO UPDATE SET is_watched=max(user_media_state.is_watched,excluded.is_watched),is_watchlisted=max(user_media_state.is_watchlisted,excluded.is_watchlisted),user_rating=coalesce(excluded.user_rating,user_media_state.user_rating),rating_at=coalesce(excluded.rating_at,user_media_state.rating_at),last_seen_run_id=excluded.last_seen_run_id,updated_at=datetime('now')
        `).run(profileId, id, Number(entity.isWatched), Number(entity.isWatchlisted), entity.userRating, entity.ratingAt, runId);
        persistPeerAggregate(this.sqlite, profileId, id, entity.peerRatings);
      }

      for (const event of snapshot.watchEvents) {
        const entityId = entityIds.get(event.entityKinoriumId);
        if (!entityId) continue;
        const sourceKey = `${profileId}:${event.entityKinoriumId}:${event.watchedAt}:${event.sequenceNumber}`;
        this.sqlite.prepare(`INSERT OR REPLACE INTO watch_events(id,profile_id,entity_id,watched_at,sequence_number,note,source_key) VALUES (?,?,?,?,?,?,?)`)
          .run(newId(), profileId, entityId, event.watchedAt, event.sequenceNumber, event.note, sourceKey);
      }
      for (const review of snapshot.reviews) {
        const entityId = entityIds.get(review.entityKinoriumId);
        if (!entityId) continue;
        this.sqlite.prepare(`
          INSERT INTO reviews(id,profile_id,entity_id,body,published_at,kinorium_url,updated_at)
          VALUES (?,?,?,?,?,?,datetime('now'))
          ON CONFLICT(profile_id,entity_id) DO UPDATE SET body=excluded.body,published_at=excluded.published_at,kinorium_url=excluded.kinorium_url,updated_at=datetime('now')
        `).run(newId(), profileId, entityId, review.body, review.publishedAt, review.kinoriumUrl);
      }
      for (const collection of snapshot.collections) {
        const collectionId = newId();
        this.sqlite.prepare(`
          INSERT INTO collections(id,profile_id,kinorium_id,name,description,kinorium_url,item_count,last_seen_run_id,updated_at)
          VALUES (?,?,?,?,?,?,?,?,datetime('now'))
          ON CONFLICT(profile_id,kinorium_id) DO UPDATE SET name=excluded.name,description=excluded.description,kinorium_url=excluded.kinorium_url,item_count=excluded.item_count,last_seen_run_id=excluded.last_seen_run_id,updated_at=datetime('now')
        `).run(collectionId, profileId, collection.kinoriumId, collection.name, collection.description, collection.kinoriumUrl, collection.items.length, runId);
        const persisted = this.sqlite.prepare("SELECT id FROM collections WHERE profile_id=? AND kinorium_id=?").get(profileId, collection.kinoriumId) as { id: string };
        for (const item of collection.items) {
          const entityId = entityIds.get(item.entityKinoriumId);
          if (!entityId) continue;
          this.sqlite.prepare(`INSERT OR REPLACE INTO collection_items(collection_id,entity_id,position,added_at,last_seen_run_id) VALUES (?,?,?,?,?)`)
            .run(persisted.id, entityId, item.position, item.addedAt, runId);
        }
      }

      if (fullReconcile) {
        // A completed reconciliation is authoritative. Remove catalog rows
        // left behind by older parser versions or entities no longer present
        // in any personal state/list. Foreign-key cascades keep FTS/lookups
        // consistent, and incomplete runs never reach this transaction.
        this.sqlite.prepare(`
          DELETE FROM catalog_entities
          WHERE NOT EXISTS (SELECT 1 FROM user_media_state s WHERE s.entity_id=catalog_entities.id)
            AND NOT EXISTS (SELECT 1 FROM collection_items i WHERE i.entity_id=catalog_entities.id)
            AND NOT EXISTS (SELECT 1 FROM recommendation_candidates rc WHERE rc.entity_id=catalog_entities.id)
        `).run();
      }

      const now = new Date().toISOString();
      this.sqlite.prepare("UPDATE profiles SET last_successful_sync_at=?, connection_state='connected', updated_at=? WHERE id=?").run(now, now, profileId);
    })();
  }

  applyRecommendationSnapshot(
    profileId: string,
    snapshotAt: string,
    sourceUrl: string,
    entities: Map<string, ScrapedEntity>,
    recommendations: ScrapedRecommendation[],
  ): string {
    if (!recommendations.length) throw new Error("Recommendation snapshot is empty");
    const uniqueRecommendations = recommendations
      .filter((item, index, values) => values.findIndex((other) => other.entityKinoriumId === item.entityKinoriumId) === index)
      .slice(0, 100);
    const snapshotId = newId();
    this.sqlite.transaction(() => {
      this.sqlite.prepare(`
        INSERT INTO recommendation_snapshots(id,profile_id,snapshot_at,source_url,candidate_count)
        VALUES (?,?,?,?,?)
      `).run(snapshotId, profileId, snapshotAt, sourceUrl, uniqueRecommendations.length);
      const maximumRank = Math.max(1, ...uniqueRecommendations.map((item) => item.sourceRank));
      for (const recommendation of uniqueRecommendations) {
        const entity = entities.get(recommendation.entityKinoriumId);
        if (!entity) throw new Error(`Recommendation entity ${recommendation.entityKinoriumId} is missing`);
        const entityId = upsertCatalogEntity(this.sqlite, entity);
        const sourceScore = maximumRank <= 1 ? 1 : 1 - ((recommendation.sourceRank - 1) / (maximumRank - 1));
        this.sqlite.prepare(`
          INSERT INTO recommendation_candidates(snapshot_id,entity_id,source_rank,source_score)
          VALUES (?,?,?,?)
        `).run(snapshotId, entityId, recommendation.sourceRank, clamp(sourceScore, 0, 1));
      }
      this.sqlite.prepare(`
        INSERT INTO sync_sources(profile_id,source_name,cursor_json,last_attempt_at,last_success_at,status,error_message)
        VALUES (?,'recommendations',NULL,?,?, 'completed',NULL)
        ON CONFLICT(profile_id,source_name) DO UPDATE SET
          last_attempt_at=excluded.last_attempt_at,
          last_success_at=excluded.last_success_at,
          status='completed',
          error_message=NULL
      `).run(profileId, snapshotAt, snapshotAt);
      this.sqlite.prepare("DELETE FROM recommendation_snapshots WHERE profile_id=? AND snapshot_at < datetime('now','-90 days')")
        .run(profileId);
      deleteOrphanCatalogEntities(this.sqlite);
    })();
    return snapshotId;
  }

  applyEnrichment(profileId: string, entity: ScrapedEntity, sampledAt = new Date().toISOString()): string {
    return this.sqlite.transaction(() => {
      const entityId = upsertCatalogEntity(this.sqlite, entity);
      this.sqlite.prepare("UPDATE catalog_entities SET last_enriched_at=? WHERE id=?").run(sampledAt, entityId);
      persistPeerAggregate(this.sqlite, profileId, entityId, entity.peerRatings, sampledAt);
      return entityId;
    })();
  }
}

function upsertCatalogEntity(sqlite: Database, entity: ScrapedEntity): string {
  const existing = sqlite.prepare("SELECT id FROM catalog_entities WHERE kinorium_id=?").get(entity.kinoriumId) as { id: string } | undefined;
  const id = existing?.id ?? newId();
  sqlite.prepare(`
    INSERT INTO catalog_entities(id,kinorium_id,entity_type,title,original_title,year_from,year_to,kinorium_url,poster_url,metadata_json,updated_at)
    VALUES (@id,@kinoriumId,@entityType,@title,@originalTitle,@yearFrom,@yearTo,@kinoriumUrl,@posterUrl,'{}',datetime('now'))
    ON CONFLICT(kinorium_id) DO UPDATE SET
      entity_type=excluded.entity_type,
      title=excluded.title,
      original_title=coalesce(excluded.original_title,catalog_entities.original_title),
      year_from=coalesce(excluded.year_from,catalog_entities.year_from),
      year_to=coalesce(excluded.year_to,catalog_entities.year_to),
      kinorium_url=excluded.kinorium_url,
      poster_url=coalesce(excluded.poster_url,catalog_entities.poster_url),
      updated_at=datetime('now')
  `).run({ id, ...entity });
  sqlite.prepare(`
    INSERT INTO media_details(
      entity_id,runtime_minutes,description,kinorium_rating,imdb_rating,critics_rating,
      seasons_count,episodes_count,age_rating,original_languages_json
    )
    VALUES (?,?,?,?,?,?,NULL,NULL,?,?)
    ON CONFLICT(entity_id) DO UPDATE SET
      runtime_minutes=coalesce(excluded.runtime_minutes,media_details.runtime_minutes),
      description=coalesce(excluded.description,media_details.description),
      kinorium_rating=coalesce(excluded.kinorium_rating,media_details.kinorium_rating),
      imdb_rating=coalesce(excluded.imdb_rating,media_details.imdb_rating),
      critics_rating=coalesce(excluded.critics_rating,media_details.critics_rating),
      age_rating=coalesce(excluded.age_rating,media_details.age_rating),
      original_languages_json=CASE
        WHEN excluded.original_languages_json='[]' THEN media_details.original_languages_json
        ELSE excluded.original_languages_json
      END
  `).run(
    id,
    entity.runtimeMinutes,
    entity.description,
    entity.kinoriumRating,
    entity.imdbRating,
    entity.criticsRating,
    entity.ageRating ?? null,
    JSON.stringify(entity.originalLanguages ?? []),
  );
  replaceLookups(sqlite, id, "genres", "entity_genres", entity.genres);
  replaceLookups(sqlite, id, "countries", "entity_countries", entity.countries);
  if (entity.keywords !== undefined) replaceLookups(sqlite, id, "keywords", "entity_keywords", entity.keywords);
  if (entity.credits !== undefined) replaceCredits(sqlite, id, entity.credits);
  return id;
}

function replaceLookups(
  sqlite: Database,
  entityId: string,
  table: "genres" | "countries" | "keywords",
  joinTable: "entity_genres" | "entity_countries" | "entity_keywords",
  values: string[],
): void {
  if (!values.length) return;
  sqlite.prepare(`DELETE FROM ${joinTable} WHERE entity_id=?`).run(entityId);
  for (const value of values) {
    sqlite.prepare(`INSERT OR IGNORE INTO ${table}(name) VALUES (?)`).run(value);
    const row = sqlite.prepare(`SELECT id FROM ${table} WHERE name=?`).get(value) as { id: number };
    sqlite.prepare(`INSERT OR IGNORE INTO ${joinTable}(entity_id,lookup_id) VALUES (?,?)`).run(entityId, row.id);
  }
}

function replaceCredits(sqlite: Database, entityId: string, credits: NonNullable<ScrapedEntity["credits"]>): void {
  sqlite.prepare("DELETE FROM credits WHERE entity_id=?").run(entityId);
  for (const credit of credits) {
    sqlite.prepare(`
      INSERT OR REPLACE INTO credits(entity_id,role,person_kinorium_id,name,position)
      VALUES (?,?,?,?,?)
    `).run(entityId, credit.role, credit.kinoriumId, credit.name, credit.position);
  }
}

function persistPeerAggregate(
  sqlite: Database,
  profileId: string,
  entityId: string,
  ratings: number[] | null | undefined,
  sampledAt = new Date().toISOString(),
): void {
  if (ratings === undefined || ratings === null) return;
  const normalized = ratings.filter((rating) => Number.isFinite(rating) && rating >= 0 && rating <= 10).sort((a, b) => a - b);
  const count = normalized.length;
  const mean = count ? normalized.reduce((sum, rating) => sum + rating, 0) / count : null;
  const median = count
    ? normalized.length % 2
      ? normalized[Math.floor(normalized.length / 2)] ?? null
      : ((normalized[(normalized.length / 2) - 1] ?? 0) + (normalized[normalized.length / 2] ?? 0)) / 2
    : null;
  const standardDeviation = count && mean !== null
    ? Math.sqrt(normalized.reduce((sum, rating) => sum + ((rating - mean) ** 2), 0) / count)
    : null;
  const histogram = Object.fromEntries(Array.from({ length: 11 }, (_value, rating) => [
    String(rating),
    normalized.filter((value) => Math.round(value) === rating).length,
  ]));
  sqlite.prepare(`
    INSERT INTO peer_rating_aggregates(
      profile_id,entity_id,rating_count,mean_rating,median_rating,standard_deviation,histogram_json,sampled_at
    ) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(profile_id,entity_id) DO UPDATE SET
      rating_count=excluded.rating_count,
      mean_rating=excluded.mean_rating,
      median_rating=excluded.median_rating,
      standard_deviation=excluded.standard_deviation,
      histogram_json=excluded.histogram_json,
      sampled_at=excluded.sampled_at
  `).run(profileId, entityId, count, mean, median, standardDeviation, JSON.stringify(histogram), sampledAt);
}

function deleteOrphanCatalogEntities(sqlite: Database): void {
  sqlite.prepare(`
    DELETE FROM catalog_entities
    WHERE NOT EXISTS (SELECT 1 FROM user_media_state s WHERE s.entity_id=catalog_entities.id)
      AND NOT EXISTS (SELECT 1 FROM collection_items i WHERE i.entity_id=catalog_entities.id)
      AND NOT EXISTS (SELECT 1 FROM recommendation_candidates rc WHERE rc.entity_id=catalog_entities.id)
  `).run();
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
