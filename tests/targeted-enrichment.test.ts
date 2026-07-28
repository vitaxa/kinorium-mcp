import { afterEach, describe, expect, it } from "vitest";
import { AccountRepository } from "../src/repositories/account-repository.js";
import { TargetedEnrichmentRepository } from "../src/repositories/targeted-enrichment-repository.js";
import { SnapshotWriter } from "../src/sync/snapshot-writer.js";
import { temporaryDatabase } from "./helpers/database.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

describe("targeted peer enrichment queue", () => {
  it("has no daily cap, coalesces duplicates, and reuses fresh aggregate evidence", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const accounts = new AccountRepository(temporary.database.db);
    await accounts.upsertSingleUser("admin", "hash");
    const profile = await accounts.getSingleProfile();
    const requests = new TargetedEnrichmentRepository(temporary.database.sqlite);

    const first = requests.enqueue(profile!.id, "Фильм", 2024);
    const second = requests.enqueue(profile!.id, "Другой фильм", 2024);
    expect(first.request.status).toBe("queued");
    expect(second.request.status).toBe("queued");
    expect(requests.claimNext()?.title).toBe("Фильм");
    const coalesced = requests.enqueue(profile!.id, "  фильм ", 2024);
    expect(coalesced.coalesced).toBe(true);
    expect(coalesced.request.status).toBe("running");

    const entity = {
      kinoriumId: "77701", entityType: "movie" as const, title: "Фильм", originalTitle: null,
      yearFrom: 2024, yearTo: null, kinoriumUrl: "https://ru.kinorium.com/77701/", posterUrl: null,
      userRating: null, ratingAt: null, isWatched: false, isWatchlisted: false, genres: [], countries: [],
      runtimeMinutes: null, description: null, kinoriumRating: null, imdbRating: null, criticsRating: null,
      peerRatings: [7, 9],
    };
    const entityId = new SnapshotWriter(temporary.database.sqlite).applyEnrichment(profile!.id, entity);
    requests.complete(first.request.id, entityId);
    const cached = requests.enqueue(profile!.id, "Фильм", 2024);
    expect(cached.cached).toBe(true);
    expect(requests.getPeerEvidence(profile!.id, entityId)).toMatchObject({ rating_count: 2, mean_rating: 8 });
  });

  it("waits for an in-flight request and reports a bounded timeout", async () => {
    const temporary = temporaryDatabase();
    cleanups.push(temporary.cleanup);
    const accounts = new AccountRepository(temporary.database.db);
    await accounts.upsertSingleUser("admin", "hash");
    const profile = await accounts.getSingleProfile();
    const requests = new TargetedEnrichmentRepository(temporary.database.sqlite);

    const queued = requests.enqueue(profile!.id, "Ожидаемый фильм", 2025);
    const claimed = requests.claimNext();
    expect(claimed?.id).toBe(queued.request.id);
    setTimeout(() => requests.fail(queued.request.id, "test completion"), 20);

    const completed = await requests.waitForTerminal(profile!.id, "Ожидаемый фильм", 2025, 500, 5);
    expect(completed.timedOut).toBe(false);
    expect(completed.request).toMatchObject({ status: "failed", error_message: "test completion" });

    requests.enqueue(profile!.id, "Долгий фильм", 2026);
    const timedOut = await requests.waitForTerminal(profile!.id, "Долгий фильм", 2026, 15, 5);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.request.status).toBe("queued");
    expect(timedOut.waitedMs).toBeGreaterThanOrEqual(10);
  });
});
