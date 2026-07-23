import { afterEach, describe, expect, it } from "vitest";
import { AccountRepository } from "../src/repositories/account-repository.js";
import { LibraryRepository } from "../src/repositories/library-repository.js";
import { SyncJobRepository } from "../src/repositories/sync-job-repository.js";
import { SnapshotWriter } from "../src/sync/snapshot-writer.js";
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
});
