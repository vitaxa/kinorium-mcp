import type { DatabaseHandle } from "../db/database.js";
import type { AppConfig } from "../config.js";
import { SyncJobRepository } from "../repositories/sync-job-repository.js";
import { KinoriumBrowserAdapter, KinoriumRateLimitedError, ReauthenticationRequiredError } from "../sync/kinorium-adapter.js";
import { SnapshotWriter } from "../sync/snapshot-writer.js";
import { newId } from "../shared/ids.js";
import type { SyncSnapshot } from "../sync/types.js";

export class SyncWorker {
  private readonly jobs: SyncJobRepository;
  private readonly writer: SnapshotWriter;

  constructor(private readonly config: AppConfig, private readonly database: DatabaseHandle, private readonly profileDir: string) {
    this.jobs = new SyncJobRepository(database.db);
    this.writer = new SnapshotWriter(database.sqlite);
  }

  async tick(): Promise<boolean> {
    const activeBrowser = await this.database.db.selectFrom("browser_sessions").select("id")
      .where("status", "=", "active").where("expires_at", ">", new Date().toISOString()).limit(1).executeTakeFirst();
    if (activeBrowser) return false;
    const job = await this.jobs.claimNext();
    if (!job) return false;
    await this.process(job);
    return true;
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
    const rows = this.database.sqlite.prepare(`
      SELECT e.kinorium_id, e.kinorium_url FROM catalog_entities e
      JOIN user_media_state s ON s.entity_id=e.id
      WHERE s.profile_id=? AND (e.last_enriched_at IS NULL OR e.last_enriched_at < datetime('now','-30 days'))
      ORDER BY coalesce(e.last_enriched_at,'') ASC LIMIT ?
    `).all(profileId, this.config.syncDetailDailyLimit) as Array<{ kinorium_id: string; kinorium_url: string }>;
    await this.jobs.updateProgress(jobId, 0, rows.length);
    let current = 0;
    for (const row of rows) {
      const entity = await adapter.enrich(row.kinorium_url);
      if (entity) {
        const snapshot: SyncSnapshot = { entities: new Map([[entity.kinoriumId, entity]]), watchEvents: [], reviews: [], collections: [] };
        this.writer.apply(profileId, runId, snapshot, false);
        this.database.sqlite.prepare("UPDATE catalog_entities SET last_enriched_at=datetime('now') WHERE kinorium_id=?").run(row.kinorium_id);
      }
      current += 1;
      await this.jobs.updateProgress(jobId, current, rows.length);
      if (current < rows.length) await delay(10_000 + Math.floor(Math.random() * 10_000));
    }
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
