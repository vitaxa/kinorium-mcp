import type { Database } from "better-sqlite3";
import { clampLimit, decodeCursor, encodeCursor } from "../shared/pagination.js";

export type DiscoveryLevel = "safe" | "balanced" | "exploratory";
export type PreferenceFeatureKind =
  | "genre"
  | "country"
  | "decade"
  | "language"
  | "director"
  | "writer"
  | "actor"
  | "keyword";

export interface RecommendationFilters {
  entityTypes?: string[];
  genres?: string[];
  countries?: string[];
  yearFrom?: number;
  yearTo?: number;
  runtimeMax?: number;
  originalLanguages?: string[];
  ageRatings?: string[];
  includeWatchlist?: boolean;
  excludeWatched?: boolean;
  discoveryLevel?: DiscoveryLevel;
}

interface RatedRow {
  id: string;
  kinorium_id: string;
  title: string;
  year_from: number | null;
  kinorium_url: string;
  user_rating: number;
  rating_at: string | null;
  updated_at: string;
  watch_count: number;
  review_body: string | null;
  original_languages_json: string | null;
}

interface CandidateRow {
  snapshot_id: string;
  id: string;
  kinorium_id: string;
  entity_type: string;
  title: string;
  original_title: string | null;
  year_from: number | null;
  year_to: number | null;
  kinorium_url: string;
  poster_url: string | null;
  last_enriched_at: string | null;
  runtime_minutes: number | null;
  description: string | null;
  kinorium_rating: number | null;
  age_rating: string | null;
  original_languages_json: string | null;
  is_watched: number | null;
  is_watchlisted: number | null;
  user_rating: number | null;
  source_rank: number;
  source_score: number;
  snapshot_at: string;
  source_url: string;
  peer_count: number | null;
  peer_mean: number | null;
  peer_median: number | null;
  peer_standard_deviation: number | null;
  peer_histogram_json: string | null;
  peer_sampled_at: string | null;
}

interface FeatureValue {
  kind: PreferenceFeatureKind;
  value: string;
}

interface PreferenceFeature extends FeatureValue {
  preference_score: number;
  sample_size: number;
}

interface TasteModel {
  meanRating: number | null;
  recentMeanRating: number | null;
  ratedCount: number;
  features: PreferenceFeature[];
  positiveAnchors: Record<string, unknown>[];
  negativeAnchors: Record<string, unknown>[];
  reviewedCount: number;
}

interface ScoredCandidate {
  row: CandidateRow;
  score: number;
  confidence: number;
  peerScore: number | null;
  peerConfidence: number;
  contentScore: number | null;
  tasteMatches: PreferenceFeature[];
  loweringReasons: PreferenceFeature[];
  diversityFeatures: Set<string>;
}

export class RecommendationRepository {
  constructor(private readonly sqlite: Database) {}

  getFreshness(profileId: string) {
    const recommendationSource = this.sqlite.prepare(`
      SELECT last_success_at, status, error_message
      FROM sync_sources WHERE profile_id=? AND source_name='recommendations'
    `).get(profileId) as Record<string, unknown> | undefined;
    const detailSource = this.sqlite.prepare(`
      SELECT last_success_at, status, error_message
      FROM sync_sources WHERE profile_id=? AND source_name='recommendation_details'
    `).get(profileId) as Record<string, unknown> | undefined;
    const current = this.sqlite.prepare(`
      SELECT rs.snapshot_at, rs.candidate_count,
        sum(CASE WHEN pra.sampled_at >= datetime('now','-14 days') THEN 1 ELSE 0 END) AS peer_enriched_count
      FROM recommendation_snapshots rs
      LEFT JOIN recommendation_candidates rc ON rc.snapshot_id=rs.id
      LEFT JOIN peer_rating_aggregates pra ON pra.profile_id=rs.profile_id AND pra.entity_id=rc.entity_id
      WHERE rs.id=(
        SELECT id FROM recommendation_snapshots WHERE profile_id=? ORDER BY snapshot_at DESC LIMIT 1
      )
      GROUP BY rs.id
    `).get(profileId) as Record<string, unknown> | undefined;
    return {
      recommendation_source: recommendationSource ?? null,
      detail_source: detailSource ?? null,
      current_snapshot: current ?? null,
    };
  }

  getTasteProfile(profileId: string, limitInput?: number) {
    const limit = clampLimit(limitInput, 10);
    const model = this.buildTasteModel(profileId);
    return {
      average_rating: model.meanRating,
      recent_average_rating: model.recentMeanRating,
      rated_count: model.ratedCount,
      reviewed_count: model.reviewedCount,
      positive_features: model.features.filter((feature) => feature.preference_score > 0)
        .sort((left, right) => right.preference_score - left.preference_score)
        .slice(0, limit),
      negative_features: model.features.filter((feature) => feature.preference_score < 0)
        .sort((left, right) => left.preference_score - right.preference_score)
        .slice(0, limit),
      positive_anchors: model.positiveAnchors.slice(0, limit),
      negative_anchors: model.negativeAnchors.slice(0, limit),
      methodology: {
        rating_centered: true,
        recency_half_life_days: 365,
        rewatch_multiplier: 1.5,
        unrated_watches_are_neutral: true,
        watchlist_is_not_positive_feedback: true,
      },
      next_cursor: null,
      ...this.getFreshness(profileId),
    };
  }

  refreshLatestScores(profileId: string): number {
    const rows = this.latestCandidates(profileId);
    if (!rows.length) return 0;
    const taste = this.buildTasteModel(profileId);
    const featuresByEntity = this.featuresForEntities(rows.map((row) => row.id), rows);
    const now = new Date().toISOString();
    const update = this.sqlite.prepare(`
      UPDATE recommendation_candidates
      SET hybrid_score=?, hybrid_confidence=?, scored_at=?
      WHERE snapshot_id=? AND entity_id=?
    `);
    this.sqlite.transaction(() => {
      for (const row of rows) {
        const scored = this.scoreCandidate(row, featuresByEntity.get(row.id) ?? [], taste);
        update.run(scored.score, scored.confidence, now, row.snapshot_id, row.id);
      }
    })();
    return rows.length;
  }

  getQuality(profileId: string) {
    const meanRow = this.sqlite.prepare(`
      SELECT avg(user_rating) AS mean_rating
      FROM user_media_state WHERE profile_id=? AND user_rating IS NOT NULL
    `).get(profileId) as { mean_rating: number | null };
    const rows = this.sqlite.prepare(`
      SELECT rs.id AS snapshot_id, rs.snapshot_at, rc.entity_id, rc.source_rank, rc.hybrid_score,
        s.user_rating,
        CASE WHEN
          EXISTS (
            SELECT 1 FROM watch_events w
            WHERE w.profile_id=rs.profile_id AND w.entity_id=rc.entity_id AND w.watched_at>rs.snapshot_at
          )
          OR (s.rating_at IS NOT NULL AND s.rating_at>rs.snapshot_at)
        THEN 1 ELSE 0 END AS engaged
      FROM recommendation_snapshots rs
      JOIN recommendation_candidates rc ON rc.snapshot_id=rs.id
      LEFT JOIN user_media_state s ON s.profile_id=rs.profile_id AND s.entity_id=rc.entity_id
      WHERE rs.profile_id=?
        AND rs.snapshot_at>=datetime('now','-30 days')
        AND rs.snapshot_at<=datetime('now','-1 day')
        AND rc.hybrid_score IS NOT NULL
      ORDER BY rs.snapshot_at DESC, rc.source_rank
    `).all(profileId) as Array<{
      snapshot_id: string;
      snapshot_at: string;
      entity_id: string;
      source_rank: number;
      hybrid_score: number;
      user_rating: number | null;
      engaged: number;
    }>;
    const latestByDay = new Map<string, typeof rows>();
    for (const row of rows) {
      const day = row.snapshot_at.slice(0, 10);
      if (!latestByDay.has(day)) latestByDay.set(day, rows.filter((candidate) => candidate.snapshot_id === row.snapshot_id));
    }
    const snapshots = [...latestByDay.values()];
    const meanRating = meanRow.mean_rating ?? 5;
    const sourceResults = snapshots.map((snapshot) => qualityForRanking(
      [...snapshot].sort((left, right) => left.source_rank - right.source_rank),
      meanRating,
    ));
    const hybridResults = snapshots.map((snapshot) => qualityForRanking(
      [...snapshot].sort((left, right) => right.hybrid_score - left.hybrid_score || left.source_rank - right.source_rank),
      meanRating,
    ));
    return {
      window_days: 30,
      eligible_daily_snapshots: snapshots.length,
      source_rank: averageQuality(sourceResults),
      hybrid_rank: averageQuality(hybridResults),
      methodology: {
        engagement_source: "later Kinorium watch or rating",
        cutoff_hours: 24,
        one_snapshot_per_day: true,
        top_k: 10,
      },
    };
  }

  analyzePreference(profileId: string, groupBy: PreferenceFeatureKind, limitInput?: number) {
    const limit = clampLimit(limitInput, 10);
    const items = this.buildTasteModel(profileId).features
      .filter((feature) => feature.kind === groupBy)
      .sort((left, right) => right.preference_score - left.preference_score)
      .slice(0, limit)
      .map((feature) => ({
        dimension: feature.value,
        value: feature.preference_score,
        sample_size: feature.sample_size,
      }));
    return { group_by: groupBy, metric: "preference_score", items, next_cursor: null, ...this.getFreshness(profileId) };
  }

  getRecommendations(
    profileId: string,
    filters: RecommendationFilters,
    options: { cursor?: string; limit?: number },
  ) {
    const limit = clampLimit(options.limit, 20);
    const offset = decodeCursor(options.cursor);
    const rows = this.latestCandidates(profileId);
    if (!rows.length) {
      return {
        items: [],
        next_cursor: null,
        message: "No successful Kinorium recommendation snapshot is available yet.",
        ...this.getFreshness(profileId),
      };
    }
    const taste = this.buildTasteModel(profileId);
    const featuresByEntity = this.featuresForEntities(rows.map((row) => row.id), rows);
    const filtered = rows.filter((row) => candidateMatches(row, featuresByEntity.get(row.id) ?? [], filters));
    const scored = filtered.map((row) => this.scoreCandidate(row, featuresByEntity.get(row.id) ?? [], taste));
    const diversified = diversify(
      scored.sort((left, right) => right.score - left.score || left.row.source_rank - right.row.source_rank),
      filters.discoveryLevel ?? "balanced",
    );
    const page = diversified.slice(offset, offset + limit);
    const hasMore = diversified.length > offset + limit;
    return {
      items: page.map((candidate) => recommendationResult(candidate)),
      next_cursor: hasMore ? encodeCursor(offset + limit) : null,
      ranking: {
        mode: "hybrid",
        weights: { kinorium_source: 0.45, similar_viewers: 0.35, content_affinity: 0.20 },
        discovery_level: filters.discoveryLevel ?? "balanced",
        score_is_predicted_rating: false,
      },
      ...this.getFreshness(profileId),
    };
  }

  getEvidence(profileId: string, entityId: string) {
    const row = this.sqlite.prepare(`
      SELECT rs.id AS snapshot_id, e.id, e.kinorium_id, e.entity_type, e.title, e.original_title, e.year_from, e.year_to,
        e.kinorium_url, e.poster_url, e.last_enriched_at,
        md.runtime_minutes, md.description, md.kinorium_rating, md.age_rating, md.original_languages_json,
        s.is_watched, s.is_watchlisted, s.user_rating,
        rc.source_rank, rc.source_score, rs.snapshot_at, rs.source_url,
        pra.rating_count AS peer_count, pra.mean_rating AS peer_mean, pra.median_rating AS peer_median,
        pra.standard_deviation AS peer_standard_deviation, pra.histogram_json AS peer_histogram_json,
        pra.sampled_at AS peer_sampled_at
      FROM recommendation_snapshots rs
      JOIN recommendation_candidates rc ON rc.snapshot_id=rs.id
      JOIN catalog_entities e ON e.id=rc.entity_id
      LEFT JOIN media_details md ON md.entity_id=e.id
      LEFT JOIN user_media_state s ON s.profile_id=rs.profile_id AND s.entity_id=e.id
      LEFT JOIN peer_rating_aggregates pra ON pra.profile_id=rs.profile_id AND pra.entity_id=e.id
      WHERE rs.id=(
        SELECT id FROM recommendation_snapshots WHERE profile_id=? ORDER BY snapshot_at DESC LIMIT 1
      ) AND (e.id=? OR e.kinorium_id=?)
      LIMIT 1
    `).get(profileId, entityId, entityId) as CandidateRow | undefined;
    if (!row) return null;
    const taste = this.buildTasteModel(profileId);
    const features = this.featuresForEntities([row.id], [row]).get(row.id) ?? [];
    return recommendationResult(this.scoreCandidate(row, features, taste));
  }

  private latestCandidates(profileId: string): CandidateRow[] {
    return this.sqlite.prepare(`
      SELECT rs.id AS snapshot_id, e.id, e.kinorium_id, e.entity_type, e.title, e.original_title, e.year_from, e.year_to,
        e.kinorium_url, e.poster_url, e.last_enriched_at,
        md.runtime_minutes, md.description, md.kinorium_rating, md.age_rating, md.original_languages_json,
        s.is_watched, s.is_watchlisted, s.user_rating,
        rc.source_rank, rc.source_score, rs.snapshot_at, rs.source_url,
        pra.rating_count AS peer_count, pra.mean_rating AS peer_mean, pra.median_rating AS peer_median,
        pra.standard_deviation AS peer_standard_deviation, pra.histogram_json AS peer_histogram_json,
        pra.sampled_at AS peer_sampled_at
      FROM recommendation_snapshots rs
      JOIN recommendation_candidates rc ON rc.snapshot_id=rs.id
      JOIN catalog_entities e ON e.id=rc.entity_id
      LEFT JOIN media_details md ON md.entity_id=e.id
      LEFT JOIN user_media_state s ON s.profile_id=rs.profile_id AND s.entity_id=e.id
      LEFT JOIN peer_rating_aggregates pra ON pra.profile_id=rs.profile_id AND pra.entity_id=e.id
      WHERE rs.id=(
        SELECT id FROM recommendation_snapshots WHERE profile_id=? ORDER BY snapshot_at DESC LIMIT 1
      )
      ORDER BY rc.source_rank
    `).all(profileId) as CandidateRow[];
  }

  private buildTasteModel(profileId: string): TasteModel {
    const rows = this.sqlite.prepare(`
      SELECT e.id, e.kinorium_id, e.title, e.year_from, e.kinorium_url,
        s.user_rating, s.rating_at, s.updated_at,
        (SELECT count(*) FROM watch_events w WHERE w.profile_id=s.profile_id AND w.entity_id=e.id) AS watch_count,
        r.body AS review_body,
        md.original_languages_json
      FROM user_media_state s
      JOIN catalog_entities e ON e.id=s.entity_id
      LEFT JOIN reviews r ON r.profile_id=s.profile_id AND r.entity_id=e.id
      LEFT JOIN media_details md ON md.entity_id=e.id
      WHERE s.profile_id=? AND s.user_rating IS NOT NULL
    `).all(profileId) as RatedRow[];
    if (!rows.length) {
      return {
        meanRating: null,
        recentMeanRating: null,
        ratedCount: 0,
        features: [],
        positiveAnchors: [],
        negativeAnchors: [],
        reviewedCount: 0,
      };
    }
    const meanRating = rows.reduce((sum, row) => sum + row.user_rating, 0) / rows.length;
    const cutoff = Date.now() - 365 * DAY_MS;
    const recentRows = rows.filter((row) => timestamp(row.rating_at ?? row.updated_at) >= cutoff);
    const recentMeanRating = recentRows.length
      ? recentRows.reduce((sum, row) => sum + row.user_rating, 0) / recentRows.length
      : null;
    const featureMap = this.featuresForEntities(rows.map((row) => row.id), rows);
    const accumulators = new Map<string, { kind: PreferenceFeatureKind; value: string; contribution: number; weight: number; entities: Set<string> }>();
    const now = Date.now();
    for (const row of rows) {
      const ageDays = Math.max(0, (now - timestamp(row.rating_at ?? row.updated_at)) / DAY_MS);
      const weight = (2 ** (-ageDays / 365)) * (row.watch_count > 1 ? 1.5 : 1);
      const centered = clamp((row.user_rating - meanRating) / 5, -1, 1);
      for (const feature of featureMap.get(row.id) ?? []) {
        const key = featureKey(feature);
        const current = accumulators.get(key) ?? {
          ...feature,
          contribution: 0,
          weight: 0,
          entities: new Set<string>(),
        };
        current.contribution += centered * weight;
        current.weight += weight;
        current.entities.add(row.id);
        accumulators.set(key, current);
      }
    }
    const features = [...accumulators.values()].map((value) => ({
      kind: value.kind,
      value: value.value,
      preference_score: clamp(value.contribution / (value.weight + 5), -1, 1),
      sample_size: value.entities.size,
    }));
    const anchors = rows.map((row) => ({
      id: row.id,
      kinorium_id: row.kinorium_id,
      title: row.title,
      year_from: row.year_from,
      kinorium_url: row.kinorium_url,
      rating: row.user_rating,
      centered_rating: row.user_rating - meanRating,
      rewatched: row.watch_count > 1,
      review_excerpt: row.review_body ? excerpt(row.review_body, 240) : null,
    }));
    return {
      meanRating,
      recentMeanRating,
      ratedCount: rows.length,
      reviewedCount: rows.filter((row) => Boolean(row.review_body)).length,
      features,
      positiveAnchors: anchors.filter((anchor) => Number(anchor.centered_rating) >= 0)
        .sort((left, right) => Number(right.centered_rating) - Number(left.centered_rating)),
      negativeAnchors: anchors.filter((anchor) => Number(anchor.centered_rating) < 0)
        .sort((left, right) => Number(left.centered_rating) - Number(right.centered_rating)),
    };
  }

  private featuresForEntities(entityIds: string[], rowsWithLanguages: Array<{ id: string; year_from: number | null; original_languages_json: string | null }>) {
    const result = new Map<string, FeatureValue[]>();
    for (const id of entityIds) result.set(id, []);
    if (!entityIds.length) return result;
    const variables = entityIds.map(() => "?").join(",");
    const lookupRows = this.sqlite.prepare(`
      SELECT eg.entity_id, 'genre' AS kind, g.name AS value
      FROM entity_genres eg JOIN genres g ON g.id=eg.lookup_id WHERE eg.entity_id IN (${variables})
      UNION ALL
      SELECT ec.entity_id, 'country', c.name
      FROM entity_countries ec JOIN countries c ON c.id=ec.lookup_id WHERE ec.entity_id IN (${variables})
      UNION ALL
      SELECT cr.entity_id, cr.role, cr.name
      FROM credits cr WHERE cr.entity_id IN (${variables}) AND cr.role IN ('director','writer','actor')
      UNION ALL
      SELECT ek.entity_id, 'keyword', k.name
      FROM entity_keywords ek JOIN keywords k ON k.id=ek.lookup_id WHERE ek.entity_id IN (${variables})
    `).all(...entityIds, ...entityIds, ...entityIds, ...entityIds) as Array<{ entity_id: string; kind: PreferenceFeatureKind; value: string }>;
    for (const row of lookupRows) result.get(row.entity_id)?.push({ kind: row.kind, value: row.value });
    for (const row of rowsWithLanguages) {
      const features = result.get(row.id);
      if (!features) continue;
      if (row.year_from) features.push({ kind: "decade", value: `${Math.floor(row.year_from / 10) * 10}s` });
      for (const language of jsonStringArray(row.original_languages_json)) {
        features.push({ kind: "language", value: language });
      }
    }
    for (const [id, values] of result) {
      result.set(id, values.filter((value, index) => values.findIndex((other) => featureKey(other) === featureKey(value)) === index));
    }
    return result;
  }

  private scoreCandidate(row: CandidateRow, features: FeatureValue[], taste: TasteModel): ScoredCandidate {
    const preferenceByFeature = new Map(taste.features.map((feature) => [featureKey(feature), feature]));
    const matched = features.flatMap((feature) => {
      const preference = preferenceByFeature.get(featureKey(feature));
      return preference ? [preference] : [];
    }).sort((left, right) => Math.abs(right.preference_score) - Math.abs(left.preference_score));
    const strongest = matched.slice(0, 5);
    const averagePreference = strongest.length
      ? strongest.reduce((sum, feature) => sum + feature.preference_score, 0) / strongest.length
      : null;
    const contentScore = averagePreference === null ? null : clamp(0.5 + averagePreference / 2, 0, 1);
    const peer = peerComponent(row);
    const components = [
      { available: true, value: row.source_score, weight: 0.45, confidence: freshnessFactor(row.snapshot_at, 7) },
      { available: peer.score !== null, value: peer.score ?? 0, weight: 0.35, confidence: peer.confidence },
      {
        available: contentScore !== null,
        value: contentScore ?? 0,
        weight: 0.20,
        confidence: Math.min(1, taste.ratedCount / 20) * Math.min(1, matched.length / 3),
      },
    ].filter((component) => component.available);
    const totalWeight = components.reduce((sum, component) => sum + component.weight, 0);
    const score = totalWeight
      ? components.reduce((sum, component) => sum + component.value * component.weight, 0) / totalWeight
      : 0;
    const confidence = totalWeight
      ? components.reduce((sum, component) => sum + component.confidence * component.weight, 0) / totalWeight
      : 0;
    const diversityFeatures = new Set(features
      .filter((feature) => feature.kind === "genre" || feature.kind === "keyword" || feature.kind === "director")
      .map(featureKey));
    return {
      row,
      score: clamp(score, 0, 1),
      confidence: clamp(confidence, 0, 1),
      peerScore: peer.score,
      peerConfidence: peer.confidence,
      contentScore,
      tasteMatches: matched.filter((feature) => feature.preference_score > 0).slice(0, 3),
      loweringReasons: matched.filter((feature) => feature.preference_score < 0).slice(0, 3),
      diversityFeatures,
    };
  }
}

function candidateMatches(row: CandidateRow, features: FeatureValue[], filters: RecommendationFilters): boolean {
  if ((filters.excludeWatched ?? true) && Boolean(row.is_watched)) return false;
  if (!(filters.includeWatchlist ?? true) && Boolean(row.is_watchlisted)) return false;
  if (filters.entityTypes?.length && !filters.entityTypes.includes(row.entity_type)) return false;
  if (filters.yearFrom !== undefined && (row.year_from === null || row.year_from < filters.yearFrom)) return false;
  if (filters.yearTo !== undefined && (row.year_from === null || row.year_from > filters.yearTo)) return false;
  if (filters.runtimeMax !== undefined && (row.runtime_minutes === null || row.runtime_minutes > filters.runtimeMax)) return false;
  if (filters.ageRatings?.length && (!row.age_rating || !caseInsensitiveIncludes(filters.ageRatings, row.age_rating))) return false;
  const languages = jsonStringArray(row.original_languages_json);
  if (filters.originalLanguages?.length && !languages.some((language) => caseInsensitiveIncludes(filters.originalLanguages ?? [], language))) return false;
  if (filters.genres?.length && !featureMatches(features, "genre", filters.genres)) return false;
  if (filters.countries?.length && !featureMatches(features, "country", filters.countries)) return false;
  return true;
}

function featureMatches(features: FeatureValue[], kind: PreferenceFeatureKind, requested: string[]): boolean {
  return features.some((feature) => feature.kind === kind && caseInsensitiveIncludes(requested, feature.value));
}

function caseInsensitiveIncludes(values: string[], candidate: string): boolean {
  return values.some((value) => value.toLocaleLowerCase() === candidate.toLocaleLowerCase());
}

function peerComponent(row: CandidateRow): { score: number | null; confidence: number } {
  if (!row.peer_count || row.peer_mean === null || !row.peer_sampled_at) return { score: null, confidence: 0 };
  const deviation = row.peer_standard_deviation ?? 0;
  const confidence = clamp(
    (row.peer_count / (row.peer_count + 5))
      * Math.max(0, 1 - deviation / 3)
      * freshnessFactor(row.peer_sampled_at, 14),
    0,
    1,
  );
  return {
    score: clamp(0.5 + confidence * ((row.peer_mean / 10) - 0.5), 0, 1),
    confidence,
  };
}

function recommendationResult(candidate: ScoredCandidate) {
  const row = candidate.row;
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
    description: row.description,
    runtime_minutes: row.runtime_minutes,
    age_rating: row.age_rating,
    original_languages: jsonStringArray(row.original_languages_json),
    kinorium_rating: row.kinorium_rating,
    personal: {
      watched: Boolean(row.is_watched),
      watchlisted: Boolean(row.is_watchlisted),
      rating: row.user_rating,
    },
    recommendation_score: round(candidate.score),
    confidence: round(candidate.confidence),
    score_is_predicted_rating: false,
    kinorium_source: {
      rank: row.source_rank,
      score: round(row.source_score),
      snapshot_at: row.snapshot_at,
      source_url: row.source_url,
    },
    similar_viewers: {
      rating_count: row.peer_count ?? 0,
      average_rating: row.peer_mean,
      median_rating: row.peer_median,
      standard_deviation: row.peer_standard_deviation,
      histogram: jsonObject(row.peer_histogram_json),
      component_score: candidate.peerScore === null ? null : round(candidate.peerScore),
      confidence: round(candidate.peerConfidence),
      sampled_at: row.peer_sampled_at,
    },
    content_affinity: {
      score: candidate.contentScore === null ? null : round(candidate.contentScore),
      taste_matches: candidate.tasteMatches,
      lowering_reasons: candidate.loweringReasons,
    },
    freshness: {
      catalog_enriched_at: row.last_enriched_at,
      similar_viewers_sampled_at: row.peer_sampled_at,
      recommendations_snapshot_at: row.snapshot_at,
    },
  };
}

function diversify(candidates: ScoredCandidate[], level: DiscoveryLevel): ScoredCandidate[] {
  const lambda = level === "safe" ? 0.92 : level === "exploratory" ? 0.70 : 0.85;
  const remaining = [...candidates];
  const selected: ScoredCandidate[] = [];
  while (remaining.length) {
    let bestIndex = 0;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < remaining.length; index += 1) {
      const candidate = remaining[index];
      if (!candidate) continue;
      const maximumSimilarity = selected.length
        ? Math.max(...selected.map((chosen) => jaccard(candidate.diversityFeatures, chosen.diversityFeatures)))
        : 0;
      const mmr = lambda * candidate.score - (1 - lambda) * maximumSimilarity;
      if (mmr > bestScore) {
        bestScore = mmr;
        bestIndex = index;
      }
    }
    const [chosen] = remaining.splice(bestIndex, 1);
    if (chosen) selected.push(chosen);
  }
  return selected;
}

function jaccard(left: Set<string>, right: Set<string>): number {
  if (!left.size && !right.size) return 0;
  const intersection = [...left].filter((value) => right.has(value)).length;
  return intersection / new Set([...left, ...right]).size;
}

function featureKey(feature: FeatureValue): string {
  return `${feature.kind}:${feature.value.toLocaleLowerCase()}`;
}

function jsonStringArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function jsonObject(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function freshnessFactor(value: string, halfLifeDays: number): number {
  const ageDays = Math.max(0, (Date.now() - timestamp(value)) / DAY_MS);
  return clamp(2 ** (-ageDays / halfLifeDays), 0, 1);
}

function timestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function excerpt(value: string, maximum: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length <= maximum ? normalized : `${normalized.slice(0, maximum - 1).trimEnd()}…`;
}

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function qualityForRanking(
  rows: Array<{ engaged: number; user_rating: number | null }>,
  meanRating: number,
): { hit: number; ndcg: number } {
  const relevance = rows.slice(0, 10).map((row) => row.engaged
    ? row.user_rating !== null && row.user_rating >= meanRating ? 2 : 1
    : 0);
  const ideal = [...rows].map((row) => row.engaged
    ? row.user_rating !== null && row.user_rating >= meanRating ? 2 : 1
    : 0).sort((left, right) => right - left).slice(0, 10);
  const dcg = discountedGain(relevance);
  const idealDcg = discountedGain(ideal);
  return {
    hit: relevance.some((value) => value > 0) ? 1 : 0,
    ndcg: idealDcg ? dcg / idealDcg : 0,
  };
}

function discountedGain(relevance: number[]): number {
  return relevance.reduce((sum, value, index) => sum + ((2 ** value) - 1) / Math.log2(index + 2), 0);
}

function averageQuality(values: Array<{ hit: number; ndcg: number }>) {
  if (!values.length) return { hit_rate_at_10: null, ndcg_at_10: null };
  return {
    hit_rate_at_10: round(values.reduce((sum, value) => sum + value.hit, 0) / values.length),
    ndcg_at_10: round(values.reduce((sum, value) => sum + value.ndcg, 0) / values.length),
  };
}

const DAY_MS = 24 * 60 * 60 * 1_000;
