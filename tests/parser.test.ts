import { describe, expect, it } from "vitest";
import { parseCollectionsPage, parseMediaPage } from "../src/sync/kinorium-parser.js";

const mediaHtml = `<!doctype html><html><body>
  <article data-id="12345" data-user-rating="9">
    <a href="/12345/"><h2 class="title">Example Film</h2></a>
    <div class="original-title">Original Example</div><span>2024, 1 ч 42 мин</span>
    <div class="genres">Drama, Comedy</div><div class="countries">France, Canada</div>
    <time datetime="2026-07-01T10:00:00Z"></time>
    <img data-src="/images/12345.jpg">
  </article>
  <a rel="next" href="?page=2">Next</a>
</body></html>`;

describe("Kinorium parser", () => {
  it("extracts a normalized media card and pagination", () => {
    const result = parseMediaPage(mediaHtml, "https://ru.kinorium.com", "ratings");
    expect(result.entities).toHaveLength(1);
    expect(result.entities[0]).toMatchObject({
      kinoriumId: "12345",
      title: "Example Film",
      originalTitle: "Original Example",
      yearFrom: 2024,
      runtimeMinutes: 102,
      userRating: 9,
      isWatched: true,
      genres: ["Drama", "Comedy"],
    });
    expect(result.nextHref).toBe("https://ru.kinorium.com/?page=2");
  });

  it("parses real Kinorium film-list cards before nested data-id widgets", () => {
    const html = `
      <div class="filmList">
        <div class="item user-status-list status_done">
          <span class="filmList__sequence">1</span>
          <div class="statusWidgetData" data-movieid="12345" data-rating="7" data-moviename="Пример фильма"></div>
          <a class="filmList__item-title-link" href="/12345/"><i class="movie-title__text">Пример фильма</i></a>
          <div class="info">
            <a class="item__name-orig"><small data-id="12345">Original Example, 2026</small></a>
            <a class="filmList__date-links date">17 июля, 21:03</a>
            <p class="filmList__extra-info">ужасы, мистика, 1 ч 50 мин<br><span class="filmList__extra-info-director">США, Новая Зеландия • <a>Director</a></span></p>
            <ul class="rating"><li class="rating_kinorium"><span class="rating__value">7.0</span></li><li class="rating_imdb"><span class="value">6.7</span></li><li class="rating_critiс"><span class="value">71%</span></li></ul>
          </div>
        </div>
      </div>
      <div class="jpaginator"><ul class="pages"><li class="active" data-page="1"><a href="?page=1">1</a></li><li data-page="2"><a href="?page=2">2</a></li><li class="lastPage" data-page="19"><a href="?page=19">19</a></li></ul></div>`;
    const result = parseMediaPage(html, "https://ru.kinorium.com", "ratings");
    expect(result.entities).toHaveLength(1);
    expect(result.entities[0]).toMatchObject({
      kinoriumId: "12345",
      title: "Пример фильма",
      originalTitle: "Original Example",
      yearFrom: 2026,
      userRating: 7,
      runtimeMinutes: 110,
      genres: ["ужасы", "мистика"],
      countries: ["США", "Новая Зеландия"],
      kinoriumRating: 7,
      imdbRating: 6.7,
      criticsRating: 71,
    });
    expect(result.nextHref).toBe("https://ru.kinorium.com/?page=2");
  });

  it("extracts custom collections", () => {
    const html = `<a href="/user/42/collection/movie/777/"><span class="title">Favorites</span></a>`;
    expect(parseCollectionsPage(html, "https://ru.kinorium.com")).toEqual([{
      kinoriumId: "777",
      name: "Favorites",
      description: null,
      kinoriumUrl: "https://ru.kinorium.com/user/42/collection/movie/777/",
    }]);
  });

  it("does not treat profile navigation as media on an empty Kinorium section", () => {
    const html = `<div class="userPage"><ul><li data-id="12345"><a href="/12345/"><span class="name">Популярные</span></a></li></ul></div>`;
    expect(parseMediaPage(html, "https://ru.kinorium.com", "reviews").entities).toEqual([]);
  });

  it("extracts a diary event and its comment from status cards", () => {
    const html = `<div class="statusList"><div class="statuses">
      <div class="item statusWidgetData with_movie" data-movieid="54321" data-status="done" data-rating="7" data-moviename="Пример дневника">
        <a class="poster" href="/54321/"><div class="kr-rating">7.0</div><img src="/movie.jpg"></a>
        <a class="date"><span class="date">17 июля, 21:03</span></a>
        <div class="statusContent"><h3><a class="movie-title__text" href="/54321/">Пример дневника</a></h3><small>Diary Example, 2026</small><p class="status-list__comment-text">Тестовый комментарий</p></div>
      </div>
    </div></div>`;
    const result = parseMediaPage(html, "https://ru.kinorium.com", "diary");
    expect(result.entities[0]).toMatchObject({ kinoriumId: "54321", title: "Пример дневника", userRating: 7 });
    expect(result.watchEvents).toHaveLength(1);
    expect(result.watchEvents[0]?.watchedAt).toMatch(/^\d{4}-07-17T18:03:00\.000Z$/);
    expect(result.reviews).toEqual([expect.objectContaining({ entityKinoriumId: "54321", body: "Тестовый комментарий" })]);
  });
});
