import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { AppConfig } from "../config.js";
import { clearStaleChromiumLocks } from "../browser/profile-locks.js";
import { looksLikeCaptcha, looksUnauthenticated, parseCollectionsPage, parseMediaPage } from "./kinorium-parser.js";
import type { ScrapedCollection, SyncSnapshot } from "./types.js";

export class ReauthenticationRequiredError extends Error {}
export class KinoriumRateLimitedError extends Error {}

export class KinoriumBrowserAdapter {
  private context?: BrowserContext;

  constructor(private readonly config: AppConfig, private readonly profileDir: string) {}

  async open(): Promise<void> {
    mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    clearStaleChromiumLocks(this.profileDir);
    this.context = await chromium.launchPersistentContext(this.profileDir, {
      headless: false,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH ?? "/usr/bin/chromium",
      locale: "ru-RU",
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    const authStatePath = process.env.BROWSER_AUTH_STATE_PATH ?? "/browser-data/auth-state.json";
    if (existsSync(authStatePath)) {
      const state = JSON.parse(readFileSync(authStatePath, "utf8")) as { cookies?: Parameters<BrowserContext["addCookies"]>[0] };
      if (state.cookies?.length) await this.context.addCookies(state.cookies);
    }
  }

  async close(): Promise<void> {
    await this.context?.close();
    this.context = undefined;
  }

  async collect(userId: string, mode: "incremental" | "full_reconcile"): Promise<SyncSnapshot> {
    const page = this.page();
    const snapshot: SyncSnapshot = { entities: new Map(), watchEvents: [], reviews: [], collections: [] };
    const maxPages = mode === "full_reconcile" ? 500 : 3;

    // Kinorium stores text comments alongside diary events. Its /reviews/ URL
    // falls back to the profile feed, so a separate pass would duplicate all
    // diary traffic without providing another source of reviews.
    for (const source of ["ratings", "watchlist", "diary"] as const) {
      const url = `${this.config.kinoriumBaseUrl}/user/${encodeURIComponent(userId)}/${source}/?page=1`;
      await this.collectPaged(page, url, source, maxPages, snapshot);
    }

    const collectionsUrl = `${this.config.kinoriumBaseUrl}/user/${encodeURIComponent(userId)}/collection/`;
    const html = await this.navigate(page, collectionsUrl);
    const collections = parseCollectionsPage(html, this.config.kinoriumBaseUrl);
    for (const collection of collections) {
      const staged: ScrapedCollection = { ...collection, items: [] };
      let next: string | null = collection.kinoriumUrl;
      let pageNumber = 0;
      while (next && pageNumber < maxPages) {
        pageNumber += 1;
        const collectionHtml = await this.navigate(page, next);
        const parsed = parseMediaPage(collectionHtml, this.config.kinoriumBaseUrl, "collection");
        for (const entity of parsed.entities) {
          mergeEntity(snapshot, entity);
          staged.items.push({ entityKinoriumId: entity.kinoriumId, position: staged.items.length + 1, addedAt: null });
        }
        next = parsed.nextHref;
        if (next) await politeDelay(3_000, 7_000);
      }
      snapshot.collections.push(staged);
    }
    return snapshot;
  }

  async enrich(url: string) {
    const page = this.page();
    const html = await this.navigate(page, url);
    return parseMediaPage(html, this.config.kinoriumBaseUrl, "collection").entities[0];
  }

  private async collectPaged(page: Page, initialUrl: string, source: "ratings" | "watchlist" | "diary" | "reviews", maxPages: number, snapshot: SyncSnapshot): Promise<void> {
    let next: string | null = initialUrl;
    let pageNumber = 0;
    while (next && pageNumber < maxPages) {
      pageNumber += 1;
      const html = await this.navigate(page, next);
      const parsed = parseMediaPage(html, this.config.kinoriumBaseUrl, source);
      for (const entity of parsed.entities) mergeEntity(snapshot, entity);
      snapshot.watchEvents.push(...parsed.watchEvents);
      snapshot.reviews.push(...parsed.reviews);
      next = parsed.nextHref;
      if (next) await politeDelay(3_000, 7_000);
    }
  }

  private async navigate(page: Page, url: string): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      const status = response?.status() ?? 0;
      if (status === 401 || status === 403) throw new ReauthenticationRequiredError(`Kinorium returned HTTP ${status}`);
      if (status === 429) {
        if (attempt === 2) throw new KinoriumRateLimitedError("Kinorium repeatedly returned HTTP 429");
        const retryAfter = response?.headers()["retry-after"];
        await delay(retryDelayMs(retryAfter, attempt));
        continue;
      }
      if (status >= 500) {
        if (attempt === 2) throw new Error(`Kinorium repeatedly returned HTTP ${status}`);
        await delay(exponentialBackoffMs(attempt));
        continue;
      }
      const html = await page.content();
      if (looksLikeCaptcha(html)) throw new ReauthenticationRequiredError("Kinorium requires CAPTCHA or browser verification");
      if (looksUnauthenticated(html)) throw new ReauthenticationRequiredError("Kinorium browser session expired");
      return html;
    }
    throw new Error("Kinorium navigation exhausted retry attempts");
  }

  private page(): Page {
    if (!this.context) throw new Error("Browser adapter is not open");
    return this.context.pages()[0] ?? (() => { throw new Error("Browser page is missing"); })();
  }
}

function mergeEntity(snapshot: SyncSnapshot, incoming: Parameters<typeof snapshot.entities.set>[1]): void {
  const existing = snapshot.entities.get(incoming.kinoriumId);
  if (!existing) {
    snapshot.entities.set(incoming.kinoriumId, incoming);
    return;
  }
  snapshot.entities.set(incoming.kinoriumId, {
    ...existing,
    ...incoming,
    title: existing.title || incoming.title,
    originalTitle: incoming.originalTitle ?? existing.originalTitle,
    yearFrom: incoming.yearFrom ?? existing.yearFrom,
    yearTo: incoming.yearTo ?? existing.yearTo,
    posterUrl: incoming.posterUrl ?? existing.posterUrl,
    isWatched: existing.isWatched || incoming.isWatched,
    isWatchlisted: existing.isWatchlisted || incoming.isWatchlisted,
    userRating: incoming.userRating ?? existing.userRating,
    ratingAt: incoming.ratingAt ?? existing.ratingAt,
    runtimeMinutes: incoming.runtimeMinutes ?? existing.runtimeMinutes,
    description: incoming.description ?? existing.description,
    kinoriumRating: incoming.kinoriumRating ?? existing.kinoriumRating,
    imdbRating: incoming.imdbRating ?? existing.imdbRating,
    criticsRating: incoming.criticsRating ?? existing.criticsRating,
    genres: unique([...existing.genres, ...incoming.genres]),
    countries: unique([...existing.countries, ...incoming.countries]),
  });
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

async function politeDelay(minimum: number, maximum: number): Promise<void> {
  await delay(Math.floor(minimum + Math.random() * (maximum - minimum)));
}

function retryDelayMs(retryAfter: string | undefined, attempt: number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(3_000, seconds * 1_000);
    const timestamp = Date.parse(retryAfter);
    if (Number.isFinite(timestamp)) return Math.max(3_000, timestamp - Date.now());
  }
  return exponentialBackoffMs(attempt);
}

function exponentialBackoffMs(attempt: number): number {
  return 5_000 * (2 ** attempt) + Math.floor(Math.random() * 1_000);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
