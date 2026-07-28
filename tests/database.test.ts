import { afterEach, describe, expect, it } from "vitest";
import { AccountRepository } from "../src/repositories/account-repository.js";
import { LibraryRepository } from "../src/repositories/library-repository.js";
import { RecommendationRepository } from "../src/repositories/recommendation-repository.js";
import { SyncJobRepository } from "../src/repositories/sync-job-repository.js";
import { SnapshotWriter } from "../src/sync/snapshot-writer.js";
import type { ScrapedEntity } from "../src/sync/types.js";
import { temporaryDatabase } from "./helpers/database.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

describe("SQLite repositories", () => {
  it("migrates, writes a snapshot, and searches FTS without network dependencies", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const accounts = new AccountRepository(temporary.database.db);
    await accounts.upsertSingleUser("admin", "hash");
    const profile = await accounts.getSingleProfile();
    expect(profile).toBeDefined();
    new SnapshotWriter(temporary.database.sqlite).apply(profile!.id, "run-1", {
      entities: new Map([["12345", {
        kinoriumId: "12345", entityType: "movie", title: "Example Film", originalTitle: "Original Example",
        yearFrom: 2024, yearTo: null, kinoriumUrl: "https://ru.kinorium.com/12345/", posterUrl: null,
        userRating: 9, ratingAt: "2026-07-01T10:00:00.000Z", isWatched: true, isWatchlisted: false,
        genres: ["Drama"], countries: ["France"], runtimeMinutes: 102, description: "A fixture",
        kinoriumRating: 8.2, imdbRating: 8, criticsRating: 90,
      }]]),
      watchEvents: [], reviews: [], collections: [],
    }, true);
    const library = new LibraryRepository(temporary.database.sqlite);
    const result = library.search(profile!.id, { query: "Example", ratingMin: 8 }, {});
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.title).toBe("Example Film");
    expect((library.getProfileSummary(profile!.id) as Record<string, unknown> | undefined)?.rated_count).toBe(1);

    new SnapshotWriter(temporary.database.sqlite).apply(profile!.id, "run-2", {
      entities: new Map(), watchEvents: [], reviews: [], collections: [],
    }, true);
    expect((library.getProfileSummary(profile!.id) as Record<string, unknown> | undefined)?.library_count).toBe(0);
  });

  it("coalesces concurrent sync requests", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const accounts = new AccountRepository(temporary.database.db);
    await accounts.upsertSingleUser("admin", "hash");
    const profile = await accounts.getSingleProfile();
    const jobs = new SyncJobRepository(temporary.database.db);
    const first = await jobs.enqueue(profile!.id, "incremental", "test");
    const second = await jobs.enqueue(profile!.id, "full_reconcile", "test");
    expect(first.coalesced).toBe(false);
    expect(second.coalesced).toBe(true);
    expect(second.job.id).toBe(first.job.id);
  });

  it("stores external recommendations without creating personal state and ranks them with anonymous peer evidence", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const accounts = new AccountRepository(temporary.database.db);
    await accounts.upsertSingleUser("admin", "hash");
    const profile = await accounts.getSingleProfile();
    const writer = new SnapshotWriter(temporary.database.sqlite);
    const liked = scrapedEntity("10001", "Любимый хоррор", {
      userRating: 10,
      isWatched: true,
      genres: ["Ужасы"],
      keywords: ["Фолк-хоррор"],
      credits: [{ role: "director", kinoriumId: "11", name: "Любимый режиссёр", position: 1 }],
    });
    const disliked = scrapedEntity("10002", "Нелюбимая комедия", {
      userRating: 2,
      isWatched: true,
      genres: ["Комедия"],
      keywords: ["Романтика"],
    });
    writer.apply(profile!.id, "personal-run", {
      entities: new Map([[liked.kinoriumId, liked], [disliked.kinoriumId, disliked]]),
      watchEvents: [
        { entityKinoriumId: liked.kinoriumId, watchedAt: "2026-07-01T10:00:00.000Z", sequenceNumber: 1, note: null },
        { entityKinoriumId: liked.kinoriumId, watchedAt: "2026-07-02T10:00:00.000Z", sequenceNumber: 2, note: null },
      ],
      reviews: [{ entityKinoriumId: liked.kinoriumId, body: "Люблю атмосферный фолк-хоррор", publishedAt: null, kinoriumUrl: null }],
      collections: [],
    }, true);

    const horrorCandidate = scrapedEntity("20001", "Новый хоррор", {
      genres: ["Ужасы"],
      keywords: ["Фолк-хоррор"],
      credits: [{ role: "director", kinoriumId: "11", name: "Любимый режиссёр", position: 1 }],
      peerRatings: [9, 9, 8],
    });
    const comedyCandidate = scrapedEntity("20002", "Новая комедия", {
      genres: ["Комедия"],
      keywords: ["Романтика"],
      peerRatings: [4, 4],
    });
    const recommendations = new Map([
      [horrorCandidate.kinoriumId, horrorCandidate],
      [comedyCandidate.kinoriumId, comedyCandidate],
      [liked.kinoriumId, liked],
    ]);
    writer.applyRecommendationSnapshot(profile!.id, new Date(Date.now() - 2 * 24 * 60 * 60 * 1_000).toISOString(), "https://ru.kinorium.com/recommendations/movies/", recommendations, [
      { entityKinoriumId: horrorCandidate.kinoriumId, sourceRank: 1 },
      { entityKinoriumId: comedyCandidate.kinoriumId, sourceRank: 2 },
      { entityKinoriumId: liked.kinoriumId, sourceRank: 3 },
    ]);
    writer.applyEnrichment(profile!.id, horrorCandidate);
    writer.applyEnrichment(profile!.id, comedyCandidate);

    const externalStateCount = temporary.database.sqlite.prepare(`
      SELECT count(*) AS count FROM user_media_state s
      JOIN catalog_entities e ON e.id=s.entity_id
      WHERE s.profile_id=? AND e.kinorium_id IN ('20001','20002')
    `).get(profile!.id) as { count: number };
    expect(externalStateCount.count).toBe(0);

    const repository = new RecommendationRepository(temporary.database.sqlite);
    expect(repository.refreshLatestScores(profile!.id)).toBe(3);
    const persistedScores = temporary.database.sqlite.prepare(`
      SELECT count(*) AS count FROM recommendation_candidates WHERE hybrid_score IS NOT NULL
    `).get() as { count: number };
    expect(persistedScores.count).toBe(3);
    expect(repository.getQuality(profile!.id)).toMatchObject({
      eligible_daily_snapshots: 1,
      source_rank: { hit_rate_at_10: 0, ndcg_at_10: 0 },
      hybrid_rank: { hit_rate_at_10: 0, ndcg_at_10: 0 },
    });
    const result = repository.getRecommendations(profile!.id, {}, {});
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      kinorium_id: "20001",
      personal: { watched: false },
      similar_viewers: { rating_count: 3, average_rating: 26 / 3 },
      score_is_predicted_rating: false,
    });
    expect(JSON.stringify(result)).not.toContain("user/");

    const taste = repository.getTasteProfile(profile!.id);
    expect(taste.positive_features).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "genre", value: "Ужасы" }),
    ]));
    expect(taste.negative_features).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "genre", value: "Комедия" }),
    ]));
    expect(taste.positive_anchors[0]).toMatchObject({
      kinorium_id: "10001",
      rewatched: true,
      review_excerpt: "Люблю атмосферный фолк-хоррор",
    });
    const library = new LibraryRepository(temporary.database.sqlite);
    expect(library.search(profile!.id, { reviewQuery: "атмосферный" }, {}).items).toHaveLength(1);
    expect(library.analyze(profile!.id, "director", "average_rating", {}, 10).items).toEqual([
      expect.objectContaining({ dimension: "Любимый режиссёр", value: 10 }),
    ]);

    writer.apply(profile!.id, "empty-personal-run", {
      entities: new Map(), watchEvents: [], reviews: [], collections: [],
    }, true);
    const preserved = temporary.database.sqlite.prepare("SELECT id FROM catalog_entities WHERE kinorium_id='20001'").get();
    expect(preserved).toBeDefined();
  });
});

function scrapedEntity(
  kinoriumId: string,
  title: string,
  overrides: Partial<ScrapedEntity> = {},
): ScrapedEntity {
  return {
    kinoriumId,
    entityType: "movie",
    title,
    originalTitle: null,
    yearFrom: 2026,
    yearTo: null,
    kinoriumUrl: `https://ru.kinorium.com/${kinoriumId}/`,
    posterUrl: null,
    userRating: null,
    ratingAt: "2026-07-01T10:00:00.000Z",
    isWatched: false,
    isWatchlisted: false,
    genres: [],
    countries: ["США"],
    runtimeMinutes: 100,
    description: null,
    kinoriumRating: 7,
    imdbRating: null,
    criticsRating: null,
    originalLanguages: ["английский"],
    ageRating: "18+",
    keywords: [],
    credits: [],
    peerRatings: null,
    ...overrides,
  };
}
