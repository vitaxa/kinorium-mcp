import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../db/types.js";
import { newId } from "../shared/ids.js";

export type SyncMode = "incremental" | "full_reconcile" | "enrich_missing";

export class SyncJobRepository {
  constructor(private readonly db: Kysely<DatabaseSchema>) {}

  async enqueue(profileId: string, mode: SyncMode, requestedBy: string) {
    const active = await this.db.selectFrom("sync_jobs")
      .selectAll()
      .where("profile_id", "=", profileId)
      .where("status", "in", ["queued", "running"])
      .executeTakeFirst();
    if (active) return { job: active, coalesced: true };

    const id = newId();
    await this.db.insertInto("sync_jobs").values({
      id,
      profile_id: profileId,
      mode,
      status: "queued",
      progress_current: 0,
      progress_total: null,
      requested_by: requestedBy,
      error_code: null,
      error_message: null,
      started_at: null,
      finished_at: null,
    }).execute();
    const job = await this.get(id);
    if (!job) throw new Error("Failed to create sync job");
    return { job, coalesced: false };
  }

  async get(id: string) {
    return this.db.selectFrom("sync_jobs").selectAll().where("id", "=", id).executeTakeFirst();
  }

  async latest(profileId: string) {
    return this.db.selectFrom("sync_jobs").selectAll()
      .where("profile_id", "=", profileId)
      .orderBy("created_at", "desc")
      .limit(1)
      .executeTakeFirst();
  }

  async claimNext() {
    return this.db.transaction().execute(async (trx) => {
      const job = await trx.selectFrom("sync_jobs").selectAll()
        .where("status", "=", "queued")
        .orderBy("created_at", "asc")
        .limit(1)
        .executeTakeFirst();
      if (!job) return undefined;
      const changed = await trx.updateTable("sync_jobs")
        .set({ status: "running", started_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .where("id", "=", job.id)
        .where("status", "=", "queued")
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows) !== 1) return undefined;
      return { ...job, status: "running" };
    });
  }

  async recoverInterrupted(): Promise<number> {
    const result = await this.db.updateTable("sync_jobs")
      .set({
        status: "failed",
        error_code: "worker_restarted",
        error_message: "Worker restarted before the synchronization completed",
        finished_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .where("status", "=", "running")
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }

  async updateProgress(id: string, current: number, total?: number) {
    await this.db.updateTable("sync_jobs").set({
      progress_current: current,
      ...(total === undefined ? {} : { progress_total: total }),
      updated_at: new Date().toISOString(),
    }).where("id", "=", id).execute();
  }

  async finish(id: string, status: "completed" | "failed" | "reauth_required" | "rate_limited", error?: { code: string; message: string }) {
    await this.db.updateTable("sync_jobs").set({
      status,
      error_code: error?.code ?? null,
      error_message: error?.message ?? null,
      finished_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).where("id", "=", id).execute();
  }
}
