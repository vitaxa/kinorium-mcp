import type { DatabaseHandle } from "../db/database.js";
import type { AppConfig } from "../config.js";
import { SyncJobRepository } from "../repositories/sync-job-repository.js";
import { RecommendationRepository } from "../repositories/recommendation-repository.js";
import { TargetedEnrichmentRepository, type TargetedEnrichmentRequest } from "../repositories/targeted-enrichment-repository.js";
import { KinoriumBrowserAdapter, KinoriumRateLimitedError, ReauthenticationRequiredError } from "../sync/kinorium-adapter.js";
import { SnapshotWriter } from "../sync/snapshot-writer.js";
import { newId } from "../shared/ids.js";
import type { SyncSnapshot } from "../sync/types.js";

export class SyncWorker {
  private readonly jobs: SyncJobRepository;
  private readonly writer: SnapshotWriter;
  private readonly recommendations: RecommendationRepository;
  private readonly targeted: TargetedEnrichmentRepository;

  constructor(private readonly config: AppConfig, private readonly database: DatabaseHandle, private readonly profileDir: string) {
    this.jobs = new SyncJobRepository(database.db);
    this.writer = new SnapshotWriter(database.sqlite);
    this.recommendations = new RecommendationRepository(database.sqlite);
    this.targeted = new TargetedEnrichmentRepository(database.sqlite);
  }

  async tick(): Promise<boolean> {
    const activeBrowser = await this.database.db.selectFrom("browser_sessions").select("id")
      .where("status", "=", "active").where("expires_at", ">", new Date().toISOString()).limit(1).executeTakeFirst();
    if (activeBrowser) return false;
    if (await this.processOneTargetedRequest()) return true;
    const job = await this.jobs.claimNext();
    if (!job) return false;
    await this.process(job);
    return true;
  }

  private async processOneTargetedRequest(): Promise<boolean> {
    const request = this.targeted.claimNext();
    if (!request) return false;
    const profile = await this.database.db.selectFrom("profiles").selectAll().where("id", "=", request.profile_id).executeTakeFirst();
    if (!profile?.kinorium_user_id) {
      this.targeted.fail(request.id, "Kinorium profile is not connected");
      return true;
    }
    const adapter = new KinoriumBrowserAdapter(this.config, this.profileDir);
    try {
      await adapter.open();
      await this.enrichTarget(adapter, request);
    } catch (error) {
      const outcome = classifyError(error);
      this.targeted.fail(request.id, outcome.message);
      if (outcome.status === "reauth_required") {
        await this.database.db.updateTable("profiles").set({ connection_state: "reauth_required", updated_at: new Date().toISOString() }).where("id", "=", request.profile_id).execute();
      }
    } finally {
      await adapter.close();
    }
    return true;
  }

  private async enrichTarget(adapter: KinoriumBrowserAdapter, request: TargetedEnrichmentRequest): Promise<void> {
    const found = await adapter.findByTitle(request.title, request.year ?? undefined);
    if (!found) {
      this.targeted.fail(request.id, "Kinorium title search returned no matching film or series");
      return;
    }
    const entity = await adapter.enrich(found.kinoriumUrl);
    if (!entity) {
      this.targeted.fail(request.id, "Kinorium item page could not be parsed");
      return;
    }
    const entityId = this.writer.applyEnrichment(request.profile_id, entity);
    this.recommendations.refreshLatestScores(request.profile_id);
    this.targeted.complete(request.id, entityId);
  }

  private async process(job: NonNullable<Awaited<ReturnType<SyncJobRepository["claimNext"]>>>): Promise<void> {
    const profile = await this.database.db.selectFrom("profiles").selectAll().where("id", "=", job.profile_id).executeTakeFirst();
    if (!profile?.kinorium_user_id) {
      await this.jobs.finish(job.id, "reauth_required", { code: "not_connected", message: "Connect Kinorium in the admin page first" });
      return;
    }
    const adapter = new KinoriumBrowserAdapter(this.config, this.profileDir);
    const runId = newId();
    await this.database.db.insertInto("sync_runs").values({
      id: runId, job_id: job.id, profile_id: profile.id, mode: job.mode, status: "running", snapshot_at: new Date().toISOString(), finished_at: null,
    }).execute();
    try {
      await adapter.open();
      if (job.mode === "enrich_missing") {
        await this.enrichMissing(adapter, profile.id, runId, job.id);
      } else {
        const snapshot = await adapter.collect(profile.kinorium_user_id, job.mode as "incremental" | "full_reconcile");
        this.writer.apply(profile.id, runId, snapshot, job.mode === "full_reconcile");
        if (snapshot.recommendations?.length && snapshot.recommendationEntities?.size) {
          this.writer.applyRecommendationSnapshot(
            profile.id,
            new Date().toISOString(),
            `${this.config.kinoriumBaseUrl}/recommendations/`,
            snapshot.recommendationEntities,
            snapshot.recommendations,
          );
          this.recommendations.refreshLatestScores(profile.id);
        } else {
          this.recordSyncSourceFailure(profile.id, "recommendations", "Recommendation feed contained no candidates");
        }
      }
      await this.jobs.finish(job.id, "completed");
      await this.database.db.updateTable("sync_runs").set({ status: "completed", finished_at: new Date().toISOString() }).where("id", "=", runId).execute();
    } catch (error) {
      const outcome = classifyError(error);
      await this.jobs.finish(job.id, outcome.status, { code: outcome.code, message: outcome.message });
      await this.database.db.updateTable("sync_runs").set({ status: outcome.status, finished_at: new Date().toISOString() }).where("id", "=", runId).execute();
      if (outcome.status === "reauth_required") {
        await this.database.db.updateTable("profiles").set({ connection_state: "reauth_required", updated_at: new Date().toISOString() }).where("id", "=", profile.id).execute();
      }
    } finally {
      await adapter.close();
    }
  }

  private async enrichMissing(adapter: KinoriumBrowserAdapter, profileId: string, runId: string, jobId: string): Promise<void> {
    const recommendationRows = this.database.sqlite.prepare(`
      SELECT e.kinorium_id, e.kinorium_url
      FROM recommendation_candidates rc
      JOIN recommendation_snapshots rs ON rs.id=rc.snapshot_id
      JOIN catalog_entities e ON e.id=rc.entity_id
      LEFT JOIN peer_rating_aggregates pra ON pra.profile_id=rs.profile_id AND pra.entity_id=e.id
      WHERE rs.id=(
        SELECT id FROM recommendation_snapshots
        WHERE profile_id=? ORDER BY snapshot_at DESC LIMIT 1
      )
        AND (
          e.last_enriched_at IS NULL
          OR e.last_enriched_at < datetime('now','-30 days')
          OR pra.sampled_at IS NULL
          OR pra.sampled_at < datetime('now','-14 days')
        )
      ORDER BY rc.source_rank
      LIMIT ?
    `).all(profileId, this.config.syncRecommendationDetailDailyLimit) as Array<{ kinorium_id: string; kinorium_url: string }>;
    const libraryRows = this.database.sqlite.prepare(`
      SELECT e.kinorium_id, e.kinorium_url FROM catalog_entities e
      JOIN user_media_state s ON s.entity_id=e.id
      WHERE s.profile_id=? AND (e.last_enriched_at IS NULL OR e.last_enriched_at < datetime('now','-30 days'))
      ORDER BY coalesce(e.last_enriched_at,'') ASC LIMIT ?
    `).all(profileId, this.config.syncDetailDailyLimit) as Array<{ kinorium_id: string; kinorium_url: string }>;
    const rows = [
      ...recommendationRows.map((row) => ({ ...row, recommendation: true })),
      ...libraryRows.map((row) => ({ ...row, recommendation: false })),
    ].filter((row, index, values) => values.findIndex((value) => value.kinorium_id === row.kinorium_id) === index);
    await this.jobs.updateProgress(jobId, 0, rows.length);
    let current = 0;
    let recommendationSuccesses = 0;
    for (const row of rows) {
      const targeted = this.targeted.claimNext();
      if (targeted) {
        try {
          await this.enrichTarget(adapter, targeted);
        } catch (error) {
          this.targeted.fail(targeted.id, classifyError(error).message);
        }
      }
      const entity = await adapter.enrich(row.kinorium_url);
      if (entity) {
        if (row.recommendation) {
          this.writer.applyEnrichment(profileId, entity);
          recommendationSuccesses += 1;
        } else {
          const snapshot: SyncSnapshot = {
            entities: new Map([[entity.kinoriumId, entity]]),
            watchEvents: [],
            reviews: [],
            collections: [],
          };
          this.writer.apply(profileId, runId, snapshot, false);
          this.database.sqlite.prepare("UPDATE catalog_entities SET last_enriched_at=datetime('now') WHERE kinorium_id=?").run(row.kinorium_id);
        }
      }
      current += 1;
      await this.jobs.updateProgress(jobId, current, rows.length);
      if (current < rows.length) await delay(10_000 + Math.floor(Math.random() * 10_000));
    }
    if (recommendationRows.length) {
      if (recommendationSuccesses === 0) {
        this.recordSyncSourceFailure(profileId, "recommendation_details", "No recommendation detail page could be parsed");
        return;
      }
      this.recommendations.refreshLatestScores(profileId);
      const now = new Date().toISOString();
      this.database.sqlite.prepare(`
        INSERT INTO sync_sources(profile_id,source_name,cursor_json,last_attempt_at,last_success_at,status,error_message)
        VALUES (?,'recommendation_details',NULL,?,?, 'completed',NULL)
        ON CONFLICT(profile_id,source_name) DO UPDATE SET
          last_attempt_at=excluded.last_attempt_at,
          last_success_at=excluded.last_success_at,
          status='completed',
          error_message=NULL
      `).run(profileId, now, now);
    }
  }

  private recordSyncSourceFailure(profileId: string, source: string, message: string): void {
    const now = new Date().toISOString();
    this.database.sqlite.prepare(`
      INSERT INTO sync_sources(profile_id,source_name,cursor_json,last_attempt_at,last_success_at,status,error_message)
      VALUES (?,?,NULL,?,NULL,'failed',?)
      ON CONFLICT(profile_id,source_name) DO UPDATE SET
        last_attempt_at=excluded.last_attempt_at,
        status='failed',
        error_message=excluded.error_message
    `).run(profileId, source, now, message);
  }
}

function classifyError(error: unknown): { status: "failed" | "reauth_required" | "rate_limited"; code: string; message: string } {
  if (error instanceof ReauthenticationRequiredError) return { status: "reauth_required", code: "reauth_required", message: error.message };
  if (error instanceof KinoriumRateLimitedError) return { status: "rate_limited", code: "rate_limited", message: error.message };
  return { status: "failed", code: "sync_failed", message: error instanceof Error ? error.message : String(error) };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
