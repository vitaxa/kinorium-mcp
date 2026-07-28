import type BetterSqlite3 from "better-sqlite3";

interface Migration {
  version: number;
  name: string;
  sql: string;
}

const migrations: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    sql: `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  kinorium_user_id TEXT UNIQUE,
  display_name TEXT,
  profile_url TEXT,
  connection_state TEXT NOT NULL DEFAULT 'disconnected',
  last_successful_sync_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS catalog_entities (
  id TEXT PRIMARY KEY,
  kinorium_id TEXT NOT NULL UNIQUE,
  entity_type TEXT NOT NULL CHECK(entity_type IN ('movie','series','episode','person','other')),
  title TEXT NOT NULL,
  original_title TEXT,
  year_from INTEGER,
  year_to INTEGER,
  kinorium_url TEXT NOT NULL,
  poster_url TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  last_enriched_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS media_details (
  entity_id TEXT PRIMARY KEY REFERENCES catalog_entities(id) ON DELETE CASCADE,
  runtime_minutes INTEGER,
  description TEXT,
  kinorium_rating REAL,
  imdb_rating REAL,
  critics_rating REAL,
  seasons_count INTEGER,
  episodes_count INTEGER
);

CREATE TABLE IF NOT EXISTS people (
  entity_id TEXT PRIMARY KEY REFERENCES catalog_entities(id) ON DELETE CASCADE,
  birth_date TEXT,
  death_date TEXT,
  professions_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS genres (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS countries (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS entity_genres (
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  lookup_id INTEGER NOT NULL REFERENCES genres(id) ON DELETE CASCADE,
  PRIMARY KEY(entity_id, lookup_id)
);
CREATE TABLE IF NOT EXISTS entity_countries (
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  lookup_id INTEGER NOT NULL REFERENCES countries(id) ON DELETE CASCADE,
  PRIMARY KEY(entity_id, lookup_id)
);

CREATE TABLE IF NOT EXISTS user_media_state (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  is_watched INTEGER NOT NULL DEFAULT 0 CHECK(is_watched IN (0,1)),
  is_watchlisted INTEGER NOT NULL DEFAULT 0 CHECK(is_watchlisted IN (0,1)),
  user_rating REAL,
  rating_at TEXT,
  watchlist_added_at TEXT,
  last_seen_run_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(profile_id, entity_id)
);

CREATE TABLE IF NOT EXISTS watch_events (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  watched_at TEXT NOT NULL,
  sequence_number INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  source_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  published_at TEXT,
  kinorium_url TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(profile_id, entity_id)
);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kinorium_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  kinorium_url TEXT NOT NULL,
  item_count INTEGER NOT NULL DEFAULT 0,
  last_seen_run_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(profile_id, kinorium_id)
);

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  position INTEGER,
  added_at TEXT,
  last_seen_run_id TEXT,
  PRIMARY KEY(collection_id, entity_id)
);

CREATE TABLE IF NOT EXISTS sync_jobs (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('incremental','full_reconcile','enrich_missing')),
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','reauth_required','rate_limited')),
  progress_current INTEGER NOT NULL DEFAULT 0,
  progress_total INTEGER,
  requested_by TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_sync_per_profile
  ON sync_jobs(profile_id) WHERE status IN ('queued','running');

CREATE TABLE IF NOT EXISTS sync_runs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES sync_jobs(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  snapshot_at TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS sync_sources (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  source_name TEXT NOT NULL,
  cursor_json TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  status TEXT NOT NULL DEFAULT 'never',
  error_message TEXT,
  PRIMARY KEY(profile_id, source_name)
);

CREATE TABLE IF NOT EXISTS oauth_records (
  model TEXT NOT NULL,
  id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  grant_id TEXT,
  user_code TEXT,
  uid TEXT,
  expires_at INTEGER,
  consumed_at INTEGER,
  PRIMARY KEY(model, id)
);
CREATE INDEX IF NOT EXISTS oauth_records_grant_id_idx ON oauth_records(grant_id);
CREATE INDEX IF NOT EXISTS oauth_records_user_code_idx ON oauth_records(user_code);
CREATE INDEX IF NOT EXISTS oauth_records_uid_idx ON oauth_records(uid);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT,
  redirect_uris_json TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS browser_sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','active','completed','expired','failed')),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS catalog_entities_fts USING fts5(
  title, original_title, content='catalog_entities', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS catalog_entities_ai AFTER INSERT ON catalog_entities BEGIN
  INSERT INTO catalog_entities_fts(rowid, title, original_title) VALUES (new.rowid, new.title, coalesce(new.original_title,''));
END;
CREATE TRIGGER IF NOT EXISTS catalog_entities_ad AFTER DELETE ON catalog_entities BEGIN
  INSERT INTO catalog_entities_fts(catalog_entities_fts, rowid, title, original_title)
  VALUES ('delete', old.rowid, old.title, coalesce(old.original_title,''));
END;
CREATE TRIGGER IF NOT EXISTS catalog_entities_au AFTER UPDATE ON catalog_entities BEGIN
  INSERT INTO catalog_entities_fts(catalog_entities_fts, rowid, title, original_title)
  VALUES ('delete', old.rowid, old.title, coalesce(old.original_title,''));
  INSERT INTO catalog_entities_fts(rowid, title, original_title) VALUES (new.rowid, new.title, coalesce(new.original_title,''));
END;

CREATE VIRTUAL TABLE IF NOT EXISTS reviews_fts USING fts5(
  body, content='reviews', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS reviews_ai AFTER INSERT ON reviews BEGIN
  INSERT INTO reviews_fts(rowid, body) VALUES (new.rowid, new.body);
END;
CREATE TRIGGER IF NOT EXISTS reviews_ad AFTER DELETE ON reviews BEGIN
  INSERT INTO reviews_fts(reviews_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
END;
CREATE TRIGGER IF NOT EXISTS reviews_au AFTER UPDATE ON reviews BEGIN
  INSERT INTO reviews_fts(reviews_fts, rowid, body) VALUES ('delete', old.rowid, old.body);
  INSERT INTO reviews_fts(rowid, body) VALUES (new.rowid, new.body);
END;

CREATE INDEX IF NOT EXISTS user_media_state_rating_idx ON user_media_state(profile_id, user_rating);
CREATE INDEX IF NOT EXISTS watch_events_date_idx ON watch_events(profile_id, watched_at DESC);
CREATE INDEX IF NOT EXISTS collection_items_position_idx ON collection_items(collection_id, position);
`,
  },
  {
    version: 2,
    name: "recommendations_and_taste_profile",
    sql: `
ALTER TABLE media_details ADD COLUMN age_rating TEXT;
ALTER TABLE media_details ADD COLUMN original_languages_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE credits (
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('director','writer','actor')),
  person_kinorium_id TEXT,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY(entity_id, role, name)
);
CREATE INDEX credits_role_name_idx ON credits(role, name);

CREATE TABLE keywords (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE entity_keywords (
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  lookup_id INTEGER NOT NULL REFERENCES keywords(id) ON DELETE CASCADE,
  PRIMARY KEY(entity_id, lookup_id)
);

CREATE TABLE recommendation_snapshots (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  snapshot_at TEXT NOT NULL,
  source_url TEXT NOT NULL,
  candidate_count INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX recommendation_snapshots_profile_date_idx
  ON recommendation_snapshots(profile_id, snapshot_at DESC);

CREATE TABLE recommendation_candidates (
  snapshot_id TEXT NOT NULL REFERENCES recommendation_snapshots(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  source_rank INTEGER NOT NULL,
  source_score REAL NOT NULL,
  hybrid_score REAL,
  hybrid_confidence REAL,
  scored_at TEXT,
  PRIMARY KEY(snapshot_id, entity_id)
);
CREATE INDEX recommendation_candidates_entity_idx ON recommendation_candidates(entity_id);

CREATE TABLE peer_rating_aggregates (
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES catalog_entities(id) ON DELETE CASCADE,
  rating_count INTEGER NOT NULL,
  mean_rating REAL,
  median_rating REAL,
  standard_deviation REAL,
  histogram_json TEXT NOT NULL DEFAULT '{}',
  sampled_at TEXT NOT NULL,
  PRIMARY KEY(profile_id, entity_id)
);
CREATE INDEX peer_rating_aggregates_sampled_idx
  ON peer_rating_aggregates(profile_id, sampled_at);
`,
  },
  {
    version: 3,
    name: "targeted_peer_enrichment",
    sql: `
CREATE TABLE targeted_enrichment_requests (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  query_key TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed')),
  entity_id TEXT REFERENCES catalog_entities(id) ON DELETE SET NULL,
  error_message TEXT,
  requested_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(profile_id, query_key)
);
CREATE INDEX targeted_enrichment_queue_idx
  ON targeted_enrichment_requests(profile_id, status, requested_at);
`,
  },
];

export function migrate(sqlite: BetterSqlite3.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  const current = sqlite.prepare("SELECT coalesce(max(version), 0) AS version FROM schema_migrations").get() as { version: number };
  for (const migration of migrations) {
    if (migration.version <= current.version) continue;
    sqlite.transaction(() => {
      sqlite.exec(migration.sql);
      sqlite.prepare("INSERT INTO schema_migrations(version, name) VALUES (?, ?)").run(migration.version, migration.name);
    })();
  }
}
