import type { ColumnType, Generated } from "kysely";

export type Timestamp = ColumnType<string, string | undefined, string>;

export interface AccountsTable {
  id: string;
  username: string;
  password_hash: string;
  created_at: Generated<string>;
  updated_at: Generated<string>;
}

export interface ProfilesTable {
  id: string;
  account_id: string;
  kinorium_user_id: string | null;
  display_name: string | null;
  profile_url: string | null;
  connection_state: string;
  last_successful_sync_at: string | null;
  created_at: Generated<string>;
  updated_at: Generated<string>;
}

export interface CatalogEntitiesTable {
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
  last_enriched_at: string | null;
  created_at: Generated<string>;
  updated_at: Generated<string>;
}

export interface MediaDetailsTable {
  entity_id: string;
  runtime_minutes: number | null;
  description: string | null;
  kinorium_rating: number | null;
  imdb_rating: number | null;
  critics_rating: number | null;
  seasons_count: number | null;
  episodes_count: number | null;
  age_rating: string | null;
  original_languages_json: string;
}

export interface PeopleTable {
  entity_id: string;
  birth_date: string | null;
  death_date: string | null;
  professions_json: string;
}

export interface NamedLookupTable {
  id: Generated<number>;
  name: string;
}

export interface EntityLookupTable {
  entity_id: string;
  lookup_id: number;
}

export interface CreditsTable {
  entity_id: string;
  role: string;
  person_kinorium_id: string | null;
  name: string;
  position: number;
}

export interface RecommendationSnapshotsTable {
  id: string;
  profile_id: string;
  snapshot_at: string;
  source_url: string;
  candidate_count: number;
  created_at: Generated<string>;
}

export interface RecommendationCandidatesTable {
  snapshot_id: string;
  entity_id: string;
  source_rank: number;
  source_score: number;
  hybrid_score: number | null;
  hybrid_confidence: number | null;
  scored_at: string | null;
}

export interface PeerRatingAggregatesTable {
  profile_id: string;
  entity_id: string;
  rating_count: number;
  mean_rating: number | null;
  median_rating: number | null;
  standard_deviation: number | null;
  histogram_json: string;
  sampled_at: string;
}

export interface TargetedEnrichmentRequestsTable {
  id: string;
  profile_id: string;
  query_key: string;
  title: string;
  year: number | null;
  status: string;
  entity_id: string | null;
  error_message: string | null;
  requested_at: Generated<string>;
  started_at: string | null;
  completed_at: string | null;
  updated_at: Generated<string>;
}

export interface UserMediaStateTable {
  profile_id: string;
  entity_id: string;
  is_watched: number;
  is_watchlisted: number;
  user_rating: number | null;
  rating_at: string | null;
  watchlist_added_at: string | null;
  last_seen_run_id: string | null;
  updated_at: Generated<string>;
}

export interface WatchEventsTable {
  id: string;
  profile_id: string;
  entity_id: string;
  watched_at: string;
  sequence_number: number;
  note: string | null;
  source_key: string;
  created_at: Generated<string>;
}

export interface ReviewsTable {
  id: string;
  profile_id: string;
  entity_id: string;
  body: string;
  published_at: string | null;
  kinorium_url: string | null;
  updated_at: Generated<string>;
}

export interface CollectionsTable {
  id: string;
  profile_id: string;
  kinorium_id: string;
  name: string;
  description: string | null;
  kinorium_url: string;
  item_count: number;
  last_seen_run_id: string | null;
  updated_at: Generated<string>;
}

export interface CollectionItemsTable {
  collection_id: string;
  entity_id: string;
  position: number | null;
  added_at: string | null;
  last_seen_run_id: string | null;
}

export interface SyncJobsTable {
  id: string;
  profile_id: string;
  mode: string;
  status: string;
  progress_current: number;
  progress_total: number | null;
  requested_by: string;
  error_code: string | null;
  error_message: string | null;
  created_at: Generated<string>;
  started_at: string | null;
  finished_at: string | null;
  updated_at: Generated<string>;
}

export interface SyncRunsTable {
  id: string;
  job_id: string;
  profile_id: string;
  mode: string;
  status: string;
  snapshot_at: string;
  started_at: Generated<string>;
  finished_at: string | null;
}

export interface SyncSourcesTable {
  profile_id: string;
  source_name: string;
  cursor_json: string | null;
  last_attempt_at: string | null;
  last_success_at: string | null;
  status: string;
  error_message: string | null;
}

export interface OauthRecordsTable {
  model: string;
  id: string;
  payload_json: string;
  grant_id: string | null;
  user_code: string | null;
  uid: string | null;
  expires_at: number | null;
  consumed_at: number | null;
}

export interface OauthClientsTable {
  client_id: string;
  client_name: string | null;
  redirect_uris_json: string;
  metadata_json: string;
  created_at: Generated<string>;
}

export interface BrowserSessionsTable {
  id: string;
  account_id: string;
  token_hash: string;
  status: string;
  expires_at: string;
  created_at: Generated<string>;
  completed_at: string | null;
}

export interface DatabaseSchema {
  accounts: AccountsTable;
  profiles: ProfilesTable;
  catalog_entities: CatalogEntitiesTable;
  media_details: MediaDetailsTable;
  people: PeopleTable;
  genres: NamedLookupTable;
  countries: NamedLookupTable;
  entity_genres: EntityLookupTable;
  entity_countries: EntityLookupTable;
  credits: CreditsTable;
  keywords: NamedLookupTable;
  entity_keywords: EntityLookupTable;
  recommendation_snapshots: RecommendationSnapshotsTable;
  recommendation_candidates: RecommendationCandidatesTable;
  peer_rating_aggregates: PeerRatingAggregatesTable;
  targeted_enrichment_requests: TargetedEnrichmentRequestsTable;
  user_media_state: UserMediaStateTable;
  watch_events: WatchEventsTable;
  reviews: ReviewsTable;
  collections: CollectionsTable;
  collection_items: CollectionItemsTable;
  sync_jobs: SyncJobsTable;
  sync_runs: SyncRunsTable;
  sync_sources: SyncSourcesTable;
  oauth_records: OauthRecordsTable;
  oauth_clients: OauthClientsTable;
  browser_sessions: BrowserSessionsTable;
}
