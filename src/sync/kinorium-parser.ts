import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import type { ScrapedCollection, ScrapedEntity, ScrapedReview, ScrapedWatchEvent } from "./types.js";

export function parseMediaPage(html: string, baseUrl: string, source: "ratings" | "watchlist" | "diary" | "reviews" | "collection") {
  const $ = cheerio.load(html);
  const entities: ScrapedEntity[] = [];
  const watchEvents: ScrapedWatchEvent[] = [];
  const reviews: ScrapedReview[] = [];
  const seen = new Set<string>();

  // Kinorium puts many nested data-id attributes inside a single film card
  // (title, people, status widgets, and so on). Parsing those nodes first can
  // mistake the account name or a sequence number for film data, so prefer the
  // stable top-level list cards and use the broad selector only for fixtures or
  // alternate layouts.
  const filmCards = $(".filmList > .item, .filmList > .user-status-list, .statusList .statuses > .item.with_movie").toArray();
  const isKinoriumProfileLayout = $(".userPage,.statusList,.filmList").length > 0;
  const candidates = filmCards.length > 0
    ? filmCards
    : isKinoriumProfileLayout
      ? []
      : $("article, [data-movie-id], [data-id], .item, .movie, .film, li").toArray();
  for (const element of candidates) {
    const root = $(element);
    const statusWidget = root.is(".statusWidgetData[data-movieid], [data-movieid]")
      ? root
      : root.find(".statusWidgetData[data-movieid], [data-movieid]").first();
    const titleLink = root.find("a.filmList__item-title-link[href],a.movie-title__text[href]").first();
    const link = (titleLink.length ? titleLink : root.find('a[href]').toArray().map((node) => $(node)).find((item) => extractKinoriumId(item.attr("href")) !== undefined));
    const href = link?.attr("href");
    const kinoriumId = statusWidget.attr("data-movieid")
      ?? extractKinoriumId(root.attr("data-id") ?? root.attr("data-movie-id") ?? href);
    if (!kinoriumId || seen.has(kinoriumId)) continue;
    const title = clean(statusWidget.attr("data-moviename") ?? "")
      || clean(root.find(".movie-title__text").first().text())
      || clean(root.find("h1,h2,h3,.title,.name").first().text())
      || clean(link?.text() ?? "");
    if (!title) continue;
    seen.add(kinoriumId);
    const text = clean(root.text());
    const years = parseYears(text);
    const status = clean(statusWidget.attr("data-status") ?? "").toLowerCase();
    const userRating = source === "collection" ? null : numberFrom(root.attr("data-user-rating")
      ?? statusWidget.attr("data-rating")
      ?? root.find(".user-rating,.rating-user,[data-rating]").first().attr("data-rating")
      ?? root.find(".user-rating,.rating-user").first().text());
    const originalTitle = originalTitleFrom(root.find(".item__name-orig,.statusContent > small,.original-title,.subtitle").first().text());
    const entity: ScrapedEntity = {
      kinoriumId,
      entityType: inferType(text, href),
      title,
      originalTitle,
      yearFrom: years.from,
      yearTo: years.to,
      kinoriumUrl: absoluteUrl(href ?? `/${kinoriumId}/`, baseUrl),
      posterUrl: absoluteUrlOrNull(root.find("img").first().attr("src") ?? root.find("img").first().attr("data-src"), baseUrl),
      userRating,
      ratingAt: dateFrom(root.find("time").first().attr("datetime") ?? root.find(".filmList__date-links,.date").first().text()),
      isWatched: source === "ratings" || status === "done" || root.hasClass("status_done"),
      isWatchlisted: source === "watchlist" || status === "future" || root.hasClass("status_future"),
      genres: genresFrom(root),
      countries: countriesFrom(root),
      runtimeMinutes: runtimeFrom(text),
      description: clean(root.find(".description,.plot,.summary").first().text()) || null,
      kinoriumRating: numberFrom(root.find("[data-kinorium-rating]").first().attr("data-kinorium-rating")
        ?? root.find(".rating_kinorium .rating__value,.rating-kinorium,.kr-rating").first().text()),
      imdbRating: numberFrom(root.find("[data-imdb-rating]").first().attr("data-imdb-rating")
        ?? root.find(".rating_imdb .value,.rating-imdb").first().text()),
      criticsRating: numberFrom(root.find("[data-critics-rating]").first().attr("data-critics-rating")
        ?? root.find('[class*="rating_criti"] .value,.rating-critics').first().text()),
    };
    entities.push(entity);

    if (source === "diary" && entity.isWatched) {
      const watchedAt = entity.ratingAt ?? dateFrom(root.find("time,.date").first().text());
      if (watchedAt) watchEvents.push({
        entityKinoriumId: kinoriumId,
        watchedAt,
        sequenceNumber: integerFrom(root.attr("data-watch-number") ?? root.find(".rewatch-count").text()) ?? 1,
        note: clean(root.find(".note,.comment").first().text()) || null,
      });
    }
    if (source === "reviews" || source === "diary") {
      const body = clean(root.find(".status-list__comment-text,.review,.comment,.text").first().text());
      if (body) reviews.push({ entityKinoriumId: kinoriumId, body, publishedAt: entity.ratingAt, kinoriumUrl: entity.kinoriumUrl });
    }
  }

  const nextHref = nextPageHref($);
  return { entities, watchEvents, reviews, nextHref: nextHref ? absoluteUrl(nextHref, baseUrl) : null };
}

export function parseCollectionsPage(html: string, baseUrl: string): Array<Omit<ScrapedCollection, "items">> {
  const $ = cheerio.load(html);
  const results: Array<Omit<ScrapedCollection, "items">> = [];
  const seen = new Set<string>();
  $('a[href*="/collection/"]').each((_index, element) => {
    const href = $(element).attr("href");
    const match = /\/collection\/(?:[^/]+\/)?(\d+)/.exec(href ?? "");
    if (!match?.[1] || seen.has(match[1])) return;
    const name = clean($(element).find(".title,.name").text()) || clean($(element).text());
    if (!name) return;
    seen.add(match[1]);
    results.push({
      kinoriumId: match[1],
      name,
      description: clean($(element).closest("article,li,.item").find(".description").text()) || null,
      kinoriumUrl: absoluteUrl(href ?? "", baseUrl),
    });
  });
  return results;
}

export function looksUnauthenticated(html: string): boolean {
  return /(?:войти|sign in|log in).{0,80}(?:парол|password)/is.test(html);
}

export function looksLikeCaptcha(html: string): boolean {
  return /captcha|cf-chl-|провер.{0,20}(?:робот|браузер)/i.test(html);
}

function extractKinoriumId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return /(?:^|\/)(\d{2,})(?:\/|$|\?)/.exec(value)?.[1];
}

function inferType(text: string, href: string | undefined): ScrapedEntity["entityType"] {
  if (/персон|actor|actress|director/i.test(href ?? "")) return "person";
  if (/эпизод|episode/i.test(text)) return "episode";
  if (/сериал|series|tv show/i.test(text)) return "series";
  return "movie";
}

function parseYears(value: string): { from: number | null; to: number | null } {
  const match = /(?<!\d)(18\d{2}|19\d{2}|20\d{2})(?:\s*[—-]\s*(18\d{2}|19\d{2}|20\d{2}))?/.exec(value);
  return { from: match?.[1] ? Number(match[1]) : null, to: match?.[2] ? Number(match[2]) : null };
}

function runtimeFrom(value: string): number | null {
  const hours = /(?:^|\s)(\d+)\s*(?:ч|h)/i.exec(value)?.[1];
  const minutes = /(?:^|\s)(\d+)\s*(?:мин|min)/i.exec(value)?.[1];
  if (!hours && !minutes) return null;
  return Number(hours ?? 0) * 60 + Number(minutes ?? 0);
}

function dateFrom(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = clean(value);
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();

  const months: Record<string, number> = {
    января: 0, февраля: 1, марта: 2, апреля: 3, мая: 4, июня: 5,
    июля: 6, августа: 7, сентября: 8, октября: 9, ноября: 10, декабря: 11,
  };
  const match = /^(\d{1,2})\s+([а-яё]+)(?:\s+(\d{4}))?(?:,?\s+(\d{1,2}):(\d{2}))?$/i.exec(trimmed);
  if (!match?.[1] || !match[2] || months[match[2].toLowerCase()] === undefined) return null;
  const now = new Date();
  let year = match[3] ? Number(match[3]) : now.getUTCFullYear();
  const month = months[match[2].toLowerCase()] ?? 0;
  const day = Number(match[1]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  // Kinorium displays the account's Moscow-local time. If a year-less date
  // would land in the future, it belongs to the preceding year.
  let timestamp = Date.UTC(year, month, day, hour - 3, minute);
  if (!match[3] && timestamp > now.getTime() + 24 * 60 * 60 * 1000) {
    year -= 1;
    timestamp = Date.UTC(year, month, day, hour - 3, minute);
  }
  return new Date(timestamp).toISOString();
}

function originalTitleFrom(value: string): string | null {
  const normalized = clean(value)
    .replace(/,\s*(?:18|19|20)\d{2}(?:\s*\([^)]*\))?\s*$/, "")
    .trim();
  return normalized || null;
}

function genresFrom(root: cheerio.Cheerio<AnyNode>): string[] {
  const explicit = root.find(".genres,.genre").text();
  if (clean(explicit)) return splitTags(explicit);
  const extra = root.find(".filmList__extra-info").first().clone();
  extra.find("br,span,a").remove();
  const withoutRuntime = extra.text()
    .replace(/,?\s*\d+\s*(?:ч|h)(?:\s*\d+\s*(?:мин|min))?/gi, "")
    .replace(/,?\s*\d+\s*(?:мин|min)/gi, "");
  return splitTags(withoutRuntime);
}

function countriesFrom(root: cheerio.Cheerio<AnyNode>): string[] {
  const explicit = root.find(".countries,.country").text();
  if (clean(explicit)) return splitTags(explicit);
  const countries = root.find(".filmList__extra-info-director").first().clone();
  countries.find("a").remove();
  return splitTags(countries.text().split("•")[0] ?? "");
}

function nextPageHref($: cheerio.CheerioAPI): string | null {
  const explicit = $('a[rel="next"], .pagination .next a, a.next').first().attr("href");
  if (explicit) return explicit;
  const paginator = $(".jpaginator").first();
  const current = Number(paginator.find("li.active").first().attr("data-page"));
  if (!Number.isInteger(current) || current < 1) return null;
  return paginator.find(`li[data-page="${current + 1}"] a[href]`).first().attr("href") ?? null;
}

function numberFrom(value: string | undefined): number | null {
  if (!value) return null;
  const match = /\d+(?:[.,]\d+)?/.exec(value);
  return match ? Number(match[0].replace(",", ".")) : null;
}

function integerFrom(value: string | undefined): number | null {
  const number = numberFrom(value);
  return number === null ? null : Math.trunc(number);
}

function splitTags(value: string): string[] {
  return clean(value).split(/[,·•]/).map(clean).filter(Boolean);
}

function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function absoluteUrl(value: string, baseUrl: string): string {
  return new URL(value, baseUrl).toString();
}

function absoluteUrlOrNull(value: string | undefined, baseUrl: string): string | null {
  return value ? absoluteUrl(value, baseUrl) : null;
}
