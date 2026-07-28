import { Cron } from "croner";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { SyncJobRepository } from "../repositories/sync-job-repository.js";
import { SyncWorker } from "./sync-worker.js";

const config = loadConfig();
const database = openDatabase(config.databasePath);
const jobs = new SyncJobRepository(database.db);
const profileDir = process.env.BROWSER_PROFILE_DIR ?? "/browser-data/profile";
const worker = new SyncWorker(config, database, profileDir);
let stopping = false;
let incrementalTimer: NodeJS.Timeout | undefined;

await jobs.recoverInterrupted();

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { stopping = true; });

const weekly = new Cron("0 4 * * 0", { timezone: process.env.TZ ?? "Europe/Moscow" }, () => void schedule("full_reconcile"));
const enrichment = new Cron("30 5 * * *", { timezone: process.env.TZ ?? "Europe/Moscow" }, () => void schedule("enrich_missing"));

scheduleNextIncremental();
await schedule("incremental");
while (!stopping) {
  const processed = await worker.tick();
  if (!processed) await delay(2_000);
}

if (incrementalTimer) clearTimeout(incrementalTimer);
weekly.stop();
enrichment.stop();
await database.close();

async function schedule(mode: "incremental" | "full_reconcile" | "enrich_missing"): Promise<void> {
  const profile = await database.db.selectFrom("profiles").selectAll().limit(1).executeTakeFirst();
  if (!profile || profile.connection_state === "disconnected") return;
  await jobs.enqueue(profile.id, mode, "scheduler");
}

function scheduleNextIncremental(): void {
  const base = config.syncIntervalHours * 60 * 60 * 1000;
  const maximumJitter = config.syncJitterMinutes * 60_000;
  const signedJitter = (Math.random() * 2 - 1) * maximumJitter;
  const delayMs = Math.max(60_000, Math.round(base + signedJitter));
  incrementalTimer = setTimeout(() => {
    void schedule("incremental").finally(() => {
      if (!stopping) scheduleNextIncremental();
    });
  }, delayMs);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
