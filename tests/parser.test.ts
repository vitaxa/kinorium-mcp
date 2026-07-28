import { describe, expect, it } from "vitest";
import { parseCatalogItemPage, parseCollectionsPage, parseMediaPage, parseSearchResponse } from "../src/sync/kinorium-parser.js";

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

  it("parses a real movie-page shape without retaining similar-user identities", () => {
    const html = `<!doctype html><html><head>
      <link rel="canonical" href="https://ru.kinorium.com/11085102/">
      <script type="application/ld+json">${JSON.stringify({
        "@type": "Movie",
        "@id": "https://ru.kinorium.com/11085102/",
        url: "https://ru.kinorium.com/11085102/",
        name: "Пример хоррора",
        alternativeHeadline: "Example Horror",
        image: "https://images.example/movie.jpg",
        description: "Описание",
        datePublished: "2026-07-30",
        genre: ["Ужасы", "Фолк-хоррор"],
        duration: "PT1H50M",
        director: [{ "@type": "Person", name: "Режиссёр", sameAs: "/name/101/" }],
        actor: [{ "@type": "Person", name: "Актёр", sameAs: "/name/202/" }],
        aggregateRating: { ratingValue: "6.9" },
        countryOfOrigin: [{ "@type": "Country", name: "США" }],
      })}</script>
    </head><body>
      <table><tr><td class="legend">язык оригинала</td><td>английский, французский</td></tr></table>
      <div class="role actor_list"><h2>сценаристы</h2>
        <a data-id="303" href="/name/303/">Сценарист</a>
      </div>
      <a class="film-page__mkrf-icon mkrf-tooltip-18"><span class="box-icon box-icon-mkrf-18"></span></a>
      <div class="people-block similar">
        <label class="people-tab-similar">Похожие <span class="rating__value">6.7</span></label>
        <section class="tab"><div class="content">
          <a href="/user/private-a/"><span class="film-page__rating-friend film-page__rating-friend_7">7</span></a>
          <a href="/user/private-b/"><span class="film-page__rating-friend film-page__rating-friend_6">6</span></a>
          <a href="/user/private-c/"><span class="film-page__rating-friend film-page__rating-friend_7">7</span></a>
        </div></section>
      </div>
      <section id="recom-genre-slider"><div class="item" data-id="99999"><a href="/99999/">Не основной фильм</a></div></section>
    </body></html>`;
    const result = parseCatalogItemPage(html, "https://ru.kinorium.com");
    expect(result).toMatchObject({
      kinoriumId: "11085102",
      title: "Пример хоррора",
      runtimeMinutes: 110,
      genres: ["Ужасы", "Фолк-хоррор"],
      countries: ["США"],
      originalLanguages: ["английский", "французский"],
      ageRating: "18+",
      peerRatings: [7, 6, 7],
    });
    expect(result?.credits).toEqual([
      { role: "director", kinoriumId: "101", name: "Режиссёр", position: 1 },
      { role: "actor", kinoriumId: "202", name: "Актёр", position: 1 },
      { role: "writer", kinoriumId: "303", name: "Сценарист", position: 1 },
    ]);
    expect(JSON.stringify(result)).not.toContain("private-a");
    expect(result?.kinoriumId).not.toBe("99999");
  });

  it("distinguishes an empty similar-viewer block from a missing block", () => {
    const base = `<link rel="canonical" href="https://ru.kinorium.com/12345/">
      <script type="application/ld+json">{"@type":"Movie","name":"Example","url":"/12345/"}</script>`;
    expect(parseCatalogItemPage(`${base}<div class="people-block similar"><section class="tab"></section></div>`, "https://ru.kinorium.com")?.peerRatings)
      .toEqual([]);
    expect(parseCatalogItemPage(base, "https://ru.kinorium.com")?.peerRatings).toBeNull();
  });

  it("parses recommendation cards and pagination without assigning personal ratings", () => {
    const html = `<div class="filmList">
      <div class="item" data-id="55555" data-user-rating="10">
        <div class="statusWidgetData" data-movieid="55555" data-moviename="Candidate" data-status=""></div>
        <a class="filmList__item-title-link" href="/55555/">Candidate</a>
      </div>
    </div><a rel="next" href="?page=2">Next</a>`;
    const result = parseMediaPage(html, "https://ru.kinorium.com/recommendations/movies/", "recommendations");
    expect(result.entities).toEqual([expect.objectContaining({
      kinoriumId: "55555",
      title: "Candidate",
      userRating: null,
      isWatched: false,
    })]);
    expect(result.nextHref).toBe("https://ru.kinorium.com/recommendations/movies/?page=2");
  });

  it("parses the HTML fragment returned by Kinorium title search", () => {
    const result = parseSearchResponse(JSON.stringify({ result: { html: `
      <div class="movieList"><div class="item" data-id="55501">
        <a class="movie-title__text" href="/55501/">Тестовый фильм</a><span>2024</span>
      </div></div>
    ` } }), "https://ru.kinorium.com");
    expect(result).toEqual([expect.objectContaining({ kinoriumId: "55501", title: "Тестовый фильм", yearFrom: 2024 })]);
  });
});
