export interface ScrapedEntity {
  kinoriumId: string;
  entityType: "movie" | "series" | "episode" | "person" | "other";
  title: string;
  originalTitle: string | null;
  yearFrom: number | null;
  yearTo: number | null;
  kinoriumUrl: string;
  posterUrl: string | null;
  userRating: number | null;
  ratingAt: string | null;
  isWatched: boolean;
  isWatchlisted: boolean;
  genres: string[];
  countries: string[];
  runtimeMinutes: number | null;
  description: string | null;
  kinoriumRating: number | null;
  imdbRating: number | null;
  criticsRating: number | null;
  credits?: ScrapedCredit[];
  keywords?: string[];
  originalLanguages?: string[];
  ageRating?: string | null;
  peerRatings?: number[] | null;
}

export interface ScrapedCredit {
  role: "director" | "writer" | "actor";
  kinoriumId: string | null;
  name: string;
  position: number;
}

export interface ScrapedRecommendation {
  entityKinoriumId: string;
  sourceRank: number;
}

export interface ScrapedWatchEvent {
  entityKinoriumId: string;
  watchedAt: string;
  sequenceNumber: number;
  note: string | null;
}

export interface ScrapedReview {
  entityKinoriumId: string;
  body: string;
  publishedAt: string | null;
  kinoriumUrl: string | null;
}

export interface ScrapedCollection {
  kinoriumId: string;
  name: string;
  description: string | null;
  kinoriumUrl: string;
  items: Array<{ entityKinoriumId: string; position: number | null; addedAt: string | null }>;
}

export interface SyncSnapshot {
  entities: Map<string, ScrapedEntity>;
  recommendationEntities?: Map<string, ScrapedEntity>;
  watchEvents: ScrapedWatchEvent[];
  reviews: ScrapedReview[];
  collections: ScrapedCollection[];
  recommendations?: ScrapedRecommendation[];
}
