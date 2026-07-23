import type { Database } from "better-sqlite3";
import { newId } from "../shared/ids.js";
import type { SyncSnapshot } from "./types.js";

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
        const existing = this.sqlite.prepare("SELECT id FROM catalog_entities WHERE kinorium_id=?").get(entity.kinoriumId) as { id: string } | undefined;
        const id = existing?.id ?? newId();
        entityIds.set(entity.kinoriumId, id);
        this.sqlite.prepare(`
          INSERT INTO catalog_entities(id,kinorium_id,entity_type,title,original_title,year_from,year_to,kinorium_url,poster_url,metadata_json,updated_at)
          VALUES (@id,@kinoriumId,@entityType,@title,@originalTitle,@yearFrom,@yearTo,@kinoriumUrl,@posterUrl,'{}',datetime('now'))
          ON CONFLICT(kinorium_id) DO UPDATE SET entity_type=excluded.entity_type,title=excluded.title,original_title=coalesce(excluded.original_title,catalog_entities.original_title),year_from=coalesce(excluded.year_from,catalog_entities.year_from),year_to=coalesce(excluded.year_to,catalog_entities.year_to),kinorium_url=excluded.kinorium_url,poster_url=coalesce(excluded.poster_url,catalog_entities.poster_url),updated_at=datetime('now')
        `).run({ id, ...entity });
        this.sqlite.prepare(`
          INSERT INTO media_details(entity_id,runtime_minutes,description,kinorium_rating,imdb_rating,critics_rating,seasons_count,episodes_count)
          VALUES (?,?,?,?,?,?,NULL,NULL)
          ON CONFLICT(entity_id) DO UPDATE SET runtime_minutes=coalesce(excluded.runtime_minutes,media_details.runtime_minutes),description=coalesce(excluded.description,media_details.description),kinorium_rating=coalesce(excluded.kinorium_rating,media_details.kinorium_rating),imdb_rating=coalesce(excluded.imdb_rating,media_details.imdb_rating),critics_rating=coalesce(excluded.critics_rating,media_details.critics_rating)
        `).run(id, entity.runtimeMinutes, entity.description, entity.kinoriumRating, entity.imdbRating, entity.criticsRating);
        this.sqlite.prepare(`
          INSERT INTO user_media_state(profile_id,entity_id,is_watched,is_watchlisted,user_rating,rating_at,last_seen_run_id,updated_at)
          VALUES (?,?,?,?,?,?,?,datetime('now'))
          ON CONFLICT(profile_id,entity_id) DO UPDATE SET is_watched=max(user_media_state.is_watched,excluded.is_watched),is_watchlisted=max(user_media_state.is_watchlisted,excluded.is_watchlisted),user_rating=coalesce(excluded.user_rating,user_media_state.user_rating),rating_at=coalesce(excluded.rating_at,user_media_state.rating_at),last_seen_run_id=excluded.last_seen_run_id,updated_at=datetime('now')
        `).run(profileId, id, Number(entity.isWatched), Number(entity.isWatchlisted), entity.userRating, entity.ratingAt, runId);
        replaceLookups(this.sqlite, id, "genres", "entity_genres", entity.genres);
        replaceLookups(this.sqlite, id, "countries", "entity_countries", entity.countries);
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
        `).run();
      }

      const now = new Date().toISOString();
      this.sqlite.prepare("UPDATE profiles SET last_successful_sync_at=?, connection_state='connected', updated_at=? WHERE id=?").run(now, now, profileId);
    })();
  }
}

function replaceLookups(sqlite: Database, entityId: string, table: "genres" | "countries", joinTable: "entity_genres" | "entity_countries", values: string[]): void {
  if (!values.length) return;
  sqlite.prepare(`DELETE FROM ${joinTable} WHERE entity_id=?`).run(entityId);
  for (const value of values) {
    sqlite.prepare(`INSERT OR IGNORE INTO ${table}(name) VALUES (?)`).run(value);
    const row = sqlite.prepare(`SELECT id FROM ${table} WHERE name=?`).get(value) as { id: number };
    sqlite.prepare(`INSERT OR IGNORE INTO ${joinTable}(entity_id,lookup_id) VALUES (?,?)`).run(entityId, row.id);
  }
}
