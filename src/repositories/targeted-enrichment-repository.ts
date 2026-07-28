import type { Database } from "better-sqlite3";
import { newId } from "../shared/ids.js";

export interface TargetedEnrichmentRequest {
  id: string;
  profile_id: string;
  query_key: string;
  title: string;
  year: number | null;
  status: "queued" | "running" | "completed" | "failed";
  entity_id: string | null;
  error_message: string | null;
  requested_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface TargetedEnrichmentWaitResult {
  request: TargetedEnrichmentRequest;
  timedOut: boolean;
  waitedMs: number;
}

export class TargetedEnrichmentRepository {
  constructor(private readonly sqlite: Database) {}

  enqueue(profileId: string, title: string, year?: number) {
    const normalizedTitle = normalize(title);
    const queryKey = `${normalizedTitle}:${year ?? ""}`;
    const existing = this.getByKey(profileId, queryKey);
    if (existing?.status === "completed" && this.hasFreshPeerSignal(profileId, existing.entity_id)) {
      return { request: existing, coalesced: true, cached: true };
    }
    if (existing?.status === "queued" || existing?.status === "running") {
      return { request: existing, coalesced: true, cached: false };
    }
    const id = existing?.id ?? newId();
    this.sqlite.prepare(`
      INSERT INTO targeted_enrichment_requests(
        id,profile_id,query_key,title,year,status,entity_id,error_message,requested_at,started_at,completed_at,updated_at
      ) VALUES (?,?,?,?,?,'queued',NULL,NULL,datetime('now'),NULL,NULL,datetime('now'))
      ON CONFLICT(profile_id,query_key) DO UPDATE SET
        title=excluded.title,
        year=excluded.year,
        status='queued',
        entity_id=NULL,
        error_message=NULL,
        requested_at=datetime('now'),
        started_at=NULL,
        completed_at=NULL,
        updated_at=datetime('now')
    `).run(id, profileId, queryKey, title.trim(), year ?? null);
    return { request: this.getByKey(profileId, queryKey)!, coalesced: Boolean(existing), cached: false };
  }

  get(profileId: string, title: string, year?: number) {
    return this.getByKey(profileId, `${normalize(title)}:${year ?? ""}`);
  }

  async waitForTerminal(
    profileId: string,
    title: string,
    year?: number,
    timeoutMs = 30_000,
    pollIntervalMs = 500,
  ): Promise<TargetedEnrichmentWaitResult> {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, timeoutMs);
    let request = this.get(profileId, title, year);
    if (!request) throw new Error("Targeted enrichment request disappeared before it could be observed");

    while ((request.status === "queued" || request.status === "running") && Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      await delay(Math.min(Math.max(1, pollIntervalMs), remainingMs));
      request = this.get(profileId, title, year) ?? request;
    }

    return {
      request,
      timedOut: request.status === "queued" || request.status === "running",
      waitedMs: Date.now() - startedAt,
    };
  }

  claimNext(): TargetedEnrichmentRequest | undefined {
    return this.sqlite.transaction(() => {
      const request = this.sqlite.prepare(`
        SELECT * FROM targeted_enrichment_requests
        WHERE status='queued' ORDER BY requested_at LIMIT 1
      `).get() as TargetedEnrichmentRequest | undefined;
      if (!request) return undefined;
      const updated = this.sqlite.prepare(`
        UPDATE targeted_enrichment_requests
        SET status='running',started_at=datetime('now'),updated_at=datetime('now')
        WHERE id=? AND status='queued'
      `).run(request.id);
      return updated.changes === 1
        ? { ...request, status: "running" as const, started_at: new Date().toISOString() }
        : undefined;
    })();
  }

  complete(id: string, entityId: string): void {
    this.sqlite.prepare(`
      UPDATE targeted_enrichment_requests
      SET status='completed',entity_id=?,error_message=NULL,completed_at=datetime('now'),updated_at=datetime('now')
      WHERE id=?
    `).run(entityId, id);
  }

  fail(id: string, message: string): void {
    this.sqlite.prepare(`
      UPDATE targeted_enrichment_requests
      SET status='failed',error_message=?,completed_at=datetime('now'),updated_at=datetime('now')
      WHERE id=?
    `).run(message.slice(0, 500), id);
  }

  getPeerEvidence(profileId: string, entityId: string | null) {
    if (!entityId) return null;
    return this.sqlite.prepare(`
      SELECT e.id, e.kinorium_id, e.title, e.original_title, e.year_from, e.kinorium_url,
        pra.rating_count, pra.mean_rating, pra.median_rating, pra.standard_deviation,
        pra.histogram_json, pra.sampled_at
      FROM catalog_entities e
      LEFT JOIN peer_rating_aggregates pra ON pra.entity_id=e.id AND pra.profile_id=?
      WHERE e.id=?
    `).get(profileId, entityId) as Record<string, unknown> | undefined ?? null;
  }

  private getByKey(profileId: string, queryKey: string): TargetedEnrichmentRequest | undefined {
    return this.sqlite.prepare(`SELECT * FROM targeted_enrichment_requests WHERE profile_id=? AND query_key=?`)
      .get(profileId, queryKey) as TargetedEnrichmentRequest | undefined;
  }

  private hasFreshPeerSignal(profileId: string, entityId: string | null): boolean {
    if (!entityId) return false;
    return Boolean(this.sqlite.prepare(`
      SELECT 1 FROM peer_rating_aggregates
      WHERE profile_id=? AND entity_id=? AND sampled_at>=datetime('now','-14 days')
    `).get(profileId, entityId));
  }
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase("ru-RU").replace(/\s+/g, " ");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
