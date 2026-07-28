import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { AccountRepository } from "../src/repositories/account-repository.js";
import { SnapshotWriter } from "../src/sync/snapshot-writer.js";
import type { ScrapedEntity } from "../src/sync/types.js";
import { SyncWorker } from "../src/worker/sync-worker.js";
import { temporaryDatabase } from "./helpers/database.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

describe("recommendation enrichment worker", () => {
  it("respects the daily recommendation detail limit and records anonymous aggregates", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const accounts = new AccountRepository(temporary.database.db);
    await accounts.upsertSingleUser("admin", "hash");
    const profile = await accounts.getSingleProfile();
    const first = candidate("70001", "First");
    const second = candidate("70002", "Second");
    new SnapshotWriter(temporary.database.sqlite).applyRecommendationSnapshot(
      profile!.id,
      new Date().toISOString(),
      "https://ru.kinorium.com/recommendations/movies/",
      new Map([[first.kinoriumId, first], [second.kinoriumId, second]]),
      [
        { entityKinoriumId: first.kinoriumId, sourceRank: 1 },
        { entityKinoriumId: second.kinoriumId, sourceRank: 2 },
      ],
    );

    const config = loadConfig({
      NODE_ENV: "test",
      SYNC_RECOMMENDATION_DETAIL_DAILY_LIMIT: "1",
      SYNC_DETAIL_DAILY_LIMIT: "1",
    });
    const worker = new SyncWorker(config, temporary.database, "/unused");
    const fakeAdapter = {
      async enrich(url: string) {
        return { ...(url.includes(first.kinoriumId) ? first : second), peerRatings: [8, 9] };
      },
    };
    const enrichMissing = (worker as unknown as {
      enrichMissing(
        adapter: { enrich(url: string): Promise<ScrapedEntity | undefined> },
        profileId: string,
        runId: string,
        jobId: string,
      ): Promise<void>;
    }).enrichMissing.bind(worker);
    await enrichMissing(fakeAdapter, profile!.id, "run", "missing-job");

    const aggregates = temporary.database.sqlite.prepare(`
      SELECT pra.rating_count, pra.mean_rating, e.kinorium_id
      FROM peer_rating_aggregates pra JOIN catalog_entities e ON e.id=pra.entity_id
      WHERE pra.profile_id=?
    `).all(profile!.id);
    expect(aggregates).toEqual([{ rating_count: 2, mean_rating: 8.5, kinorium_id: first.kinoriumId }]);
    expect(temporary.database.sqlite.prepare(`
      SELECT status FROM sync_sources WHERE profile_id=? AND source_name='recommendation_details'
    `).get(profile!.id)).toEqual({ status: "completed" });
  });
});

function candidate(kinoriumId: string, title: string): ScrapedEntity {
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
    ratingAt: null,
    isWatched: false,
    isWatchlisted: false,
    genres: ["драма"],
    countries: ["США"],
    runtimeMinutes: 100,
    description: null,
    kinoriumRating: 7,
    imdbRating: null,
    criticsRating: null,
    credits: [],
    keywords: ["драма"],
    originalLanguages: ["английский"],
    ageRating: "16+",
    peerRatings: null,
  };
}
