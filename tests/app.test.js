// Automatischer Test der App gegen nachgebaute Spotify-, MusicBrainz- und Apple-Music-Antworten.
// Optional, nur für Entwickler: braucht Node.js und Playwright (npm i -D playwright).
// Start im Repo-Ordner: node tests/app.test.js
const { chromium, devices } = require("playwright");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");
const PORT = 8765;
const BASE = `http://localhost:${PORT}/spotify-genre/`;
const CLIENT_ID = "ca9c8f470b6f41209aab02b76c8fff46";
const COVER = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#c0392b"/><circle cx="5" cy="5" r="3" fill="#f5b041"/></svg>');
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };

// Statischer Server, der die App wie GitHub Pages unter /spotify-genre/ ausliefert.
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, BASE).pathname).replace(/^\/spotify-genre\//, "/");
  if (p.endsWith("/")) p += "index.html";
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});

// ---- Nachgebaute Daten ----
const ARTISTS = {
  a1: { name: "Die Band", mbid: "M1", mbGenres: [{ name: "garage rock", count: 2 }, { name: "indie rock", count: 9 }, { name: "modern rock", count: 5 }, { name: "junk", count: 0 }] },
  a2: { name: "Feature Gast", mbid: "M2", mbGenres: [{ name: "german hip hop", count: 3 }] },
  a3: { name: "Ohne Daten" },                        // kennt niemand
  a4: { name: "The Namen", byName: "M4", mbGenres: [{ name: "synthpop", count: 1 }] }, // nur per Namenssuche
  a5: { name: "Leer" },                              // MusicBrainz leer, Apple kennt den Song
};
const TRACKS = {
  t1: { name: "Erster Song", artists: ["a1", "a2"] },
  t2: { name: "Feature Song", artists: ["a3", "a2"] }, // 1. Künstler ohne Genres, 2. mit
  t3: { name: "Niemand", artists: ["a3"] },
  t4: { name: "Per Name", artists: ["a4"] },
  t5: { name: "Apple Song", artists: ["a5"] },
};
const artistObj = (id) => ({ id, name: ARTISTS[id].name, type: "artist", external_urls: { spotify: `https://open.spotify.com/artist/${id}` } });

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  const S = { mode: "track", track: "t1", mbDown: false, appleDown: false, spotifyArtist500: false, controlFail: false };
  const calls = { cp: [], artist: 0, refresh: 0, mb: [], apple: 0, lb: 0, wiki: [], control: [], lrc: [] };
  let challenge;

  await ctx.route("https://accounts.spotify.com/authorize*", (r) => {
    const u = new URL(r.request().url());
    assert.equal(u.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(u.searchParams.get("scope"), "user-read-currently-playing user-modify-playback-state");
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    assert.equal(u.searchParams.get("redirect_uri"), "https://kriol32.github.io/spotify-genre/");
    challenge = u.searchParams.get("code_challenge");
    r.fulfill({ status: 302, headers: { location: `${BASE}?code=CODE1&state=${u.searchParams.get("state")}` } });
  });
  let tokenN = 0;
  await ctx.route("https://accounts.spotify.com/api/token", (r) => {
    const b = new URLSearchParams(r.request().postData());
    assert.equal(b.get("client_id"), CLIENT_ID);
    assert(!b.has("client_secret"), "nie ein Client Secret senden");
    if (b.get("grant_type") === "authorization_code") {
      assert.equal(crypto.createHash("sha256").update(b.get("code_verifier")).digest("base64url"), challenge, "PKCE");
    } else { assert.equal(b.get("refresh_token"), "RT"); calls.refresh++; }
    tokenN++;
    r.fulfill({ json: { access_token: `AT${tokenN}`, refresh_token: b.get("grant_type") === "authorization_code" ? "RT" : undefined, expires_in: 3600, scope: "user-read-currently-playing user-modify-playback-state" } });
  });
  await ctx.route("https://api.spotify.com/v1/**", (r) => {
    const url = r.request().url();
    const auth = r.request().headers().authorization;
    if (url.includes("/artists/")) {
      calls.artist++;
      if (S.spotifyArtist500) return r.fulfill({ status: 500, json: { error: { status: 500, message: "kaputt" } } });
      return r.fulfill({ json: artistObj(url.split("/artists/")[1]) }); // Dev Mode 2026: kein genres-Feld
    }
    if (r.request().method() !== "GET") {
      calls.control.push(`${r.request().method()} ${new URL(url).pathname}${new URL(url).search}`);
      if (S.controlFail) return r.fulfill({ status: 403, json: { error: { status: 403, message: "Player command failed: Premium required" } } });
      if (url.endsWith("/pause")) S.mode = "paused";
      if (url.endsWith("/play")) S.mode = "track";
      if (url.endsWith("/next")) S.track = "t2";
      return r.fulfill({ status: 204 });
    }
    calls.cp.push([Date.now(), S.mode]);
    const m = S.mode;
    if (m === "401" && auth === "Bearer AT1") return r.fulfill({ status: 401, json: { error: { status: 401, message: "expired" } } });
    if (m === "204") return r.fulfill({ status: 204 });
    if (m === "429") return r.fulfill({ status: 429, headers: { "Retry-After": "2", "Access-Control-Expose-Headers": "Retry-After", "Access-Control-Allow-Origin": "*" } });
    if (m === "500") return r.fulfill({ status: 500, json: { error: { status: 500, message: "Server error" } } });
    if (m === "episode") return r.fulfill({ json: { is_playing: true, currently_playing_type: "episode", item: { type: "episode", name: "Folge 12", show: { name: "Mein Podcast" } } } });
    const t = TRACKS[S.track];
    r.fulfill({ json: { is_playing: m !== "paused", progress_ms: 61000, currently_playing_type: "track", item: {
      type: "track", id: S.track, name: t.name, duration_ms: 200000,
      external_urls: { spotify: `https://open.spotify.com/track/${S.track}` },
      artists: t.artists.map(artistObj), album: { name: "Album", images: [{ url: COVER }] } } } });
  });
  await ctx.route("https://musicbrainz.org/ws/2/**", (r) => {
    const u = new URL(r.request().url());
    calls.mb.push([Date.now(), u.pathname]);
    assert.equal(u.searchParams.get("fmt"), "json");
    if (S.mbDown) return r.fulfill({ status: 503, body: "busy" });
    if (u.pathname === "/ws/2/url") {
      const id = u.searchParams.get("resource").split("/artist/")[1];
      const mbid = ARTISTS[id]?.mbid;
      return mbid ? r.fulfill({ json: { relations: [{ type: "free streaming", artist: { id: mbid } }] } })
        : r.fulfill({ status: 404, json: { error: "Not Found" } });
    }
    if (u.pathname === "/ws/2/artist") {
      const q = u.searchParams.get("query");
      const a = Object.values(ARTISTS).find((x) => x.byName && q === `artist:"${x.name}"`);
      return r.fulfill({ json: { artists: a ? [{ id: "WRONG", name: "Namen Anders", score: 100 }, { id: a.byName, name: "Namen", score: 95 }] : [{ id: "MX", name: "Jemand", score: 98 }] } });
    }
    const a = Object.values(ARTISTS).find((x) => u.pathname === `/ws/2/artist/${x.mbid || x.byName}`);
    assert.equal(u.searchParams.get("inc"), "genres");
    r.fulfill({ json: { genres: a?.mbGenres || [] } });
  });
  await ctx.route("https://itunes.apple.com/**", (r) => {
    calls.apple++;
    if (S.appleDown) return r.abort();
    const term = new URL(r.request().url()).searchParams.get("term");
    if (term === "Die Band Erster Song" && S.appleForT1) return r.fulfill({ json: { results: [{ artistName: "Die Band", primaryGenreName: "Alternative" }] }, headers: { "Access-Control-Allow-Origin": "*" } });
    const results = term === "Leer Apple Song"
      ? [{ artistName: "Andere", trackName: "x", primaryGenreName: "Pop" }, { artistName: "Leer", trackName: "Apple Song", primaryGenreName: "Hip-Hop/Rap" }]
      : [];
    r.fulfill({ json: { resultCount: results.length, results }, headers: { "Access-Control-Allow-Origin": "*" } });
  });

  await ctx.route("https://lrclib.net/api/**", (r) => {
    const u = new URL(r.request().url());
    const p = u.searchParams;
    calls.lrc.push(`${u.pathname} ${p.get("track_name")}`);
    const cors = { "Access-Control-Allow-Origin": "*" };
    // „Erster Song“ nur über die Suche (Albumname passt nicht), mit einem Treffer falscher Länge davor.
    if (u.pathname === "/api/search" && p.get("track_name") === "Erster Song") {
      assert.equal(p.get("artist_name"), "Die Band");
      return r.fulfill({ headers: cors, json: [
        { duration: 250, syncedLyrics: "[00:01.00] Falsche Version" },
        { duration: 200, syncedLyrics: "[00:00.50] Eins\n[01:00.00] Zwei\n[01:30.00][02:30.00] Drei\n[02:00.00]\n" },
      ] });
    }
    if (u.pathname === "/api/get" && p.get("track_name") === "Per Name") {
      assert.equal(p.get("duration"), "200");
      return r.fulfill({ headers: cors, json: { duration: 200, plainLyrics: "Nur Text\nohne Zeit" } });
    }
    r.fulfill(u.pathname === "/api/search" ? { headers: cors, json: [] } : { status: 404, headers: cors, json: { message: "Not found" } });
  });
  await ctx.route("https://labs.api.listenbrainz.org/**", (r) => {
    calls.lb++;
    const u = new URL(r.request().url());
    assert.equal(u.pathname, "/similar-artists/json");
    assert(u.searchParams.get("algorithm"));
    const mbid = u.searchParams.get("artist_mbids");
    r.fulfill({ json: mbid === "M1" ? [
      { artist_mbid: "S2", name: "Zweite Band", score: 500, reference_mbid: "M1" },
      { artist_mbid: "S1", name: "Erste Band", score: 900, reference_mbid: "M1" },
      { artist_mbid: "M2", name: "Feature Gast", score: 800, reference_mbid: "M1" }, // schon im Song: ausblenden
    ] : [], headers: { "Access-Control-Allow-Origin": "*" } });
  });
  await ctx.route(/https:\/\/(en|de)\.wikipedia\.org\/.*/, (r) => {
    const u = new URL(r.request().url());
    calls.wiki.push(u.host);
    assert.equal(u.searchParams.get("origin"), "*");
    assert.equal(u.host, "de.wikipedia.org");
    assert.equal(u.searchParams.get("titles"), "Indie-Rock");
    r.fulfill({ json: { query: { pages: { 2: { title: "Indie-Rock", extract: "Indie-Rock ist eine Stilrichtung der Rockmusik.", fullurl: "https://de.wikipedia.org/wiki/Indie-Rock" } } } } });
  });
  await ctx.route("https://www.wikidata.org/**", (r) => {
    const u = new URL(r.request().url());
    const p = u.searchParams;
    calls.wiki.push("wikidata");
    assert.equal(p.get("origin"), "*");
    const c = (id) => ({ mainsnak: { datavalue: { value: { id } } } });
    const genre = [c("Q188451")];
    if (p.get("action") === "wbsearchentities") {
      assert.equal(p.get("search"), "indie rock");
      // Erster Treffer ist kein Genre (z. B. ein Album) und muss übersprungen werden.
      return r.fulfill({ json: { search: [{ id: "Q999" }, { id: "Q11365" }] } });
    }
    if (p.get("ids") === "Q999|Q11365") {
      return r.fulfill({ json: { entities: {
        Q999: { claims: { P31: [c("Q482994")] }, labels: { en: { value: "Indie Rock (Album)" } } },
        Q11365: { claims: { P31: genre, P279: [c("Q11399"), c("Q188451")], P737: [c("Q1298934"), c("Q5")] },
          sitelinks: { dewiki: { title: "Indie-Rock" } }, labels: { de: { value: "Indie-Rock" } } },
      } } });
    }
    assert.equal(p.get("ids"), "Q11399|Q1298934|Q5");
    r.fulfill({ json: { entities: {
      Q11399: { claims: { P31: genre }, labels: { de: { value: "Rockmusik" } } },
      Q1298934: { claims: { P31: genre }, labels: { en: { value: "Punk rock" } } },
      Q5: { claims: { P31: [c("Q215627")] }, labels: { de: { value: "Mensch" } } }, // kein Genre: ausblenden
    } } });
  });

  const tags = () => page.$$eval("#genres li", (l) => l.map((x) => x.textContent));
  const source = () => page.textContent("#genre-source");
  const waitTags = (expected, ms = 9000) => page.waitForFunction(
    (exp) => [...document.querySelectorAll("#genres li")].map((x) => x.textContent).join("|") === exp,
    expected.join("|"), { timeout: ms }).catch(async () => assert.deepEqual(await tags(), expected));
  const step = async (name, fn) => { await fn(); console.log("  ✓", name); };

  // Alter Cache mit leeren Listen (v1/v2) muss verschwinden.
  await ctx.addInitScript(() => {
    if (!sessionStorage.seeded) { localStorage.sg_genre_cache = '{"a1":[]}'; localStorage.sg_genre_cache_v2 = '{"a1":{"genres":[]}}'; sessionStorage.seeded = 1; }
  });

  await step("Login-Seite erscheint", async () => {
    await page.goto(BASE);
    await page.waitForSelector("#login-view:not([hidden])");
  });

  await step("PKCE-Login, Code verschwindet aus der Adresse, Tokens gespeichert", async () => {
    await page.click("#login");
    await page.waitForSelector("#track:not([hidden])");
    assert.equal(new URL(page.url()).search, "");
    const ls = await page.evaluate(() => ({ ...localStorage }));
    assert(ls.sg_access_token && ls.sg_refresh_token === "RT" && !ls.sg_pkce_verifier);
    assert(!ls.sg_genre_cache && !ls.sg_genre_cache_v2, "alter Cache gelöscht");
  });

  await step("Song, Künstler, Fortschritt, Links", async () => {
    assert.equal(await page.textContent("#title"), "Erster Song");
    assert.equal(await page.textContent("#artist"), "Die Band, Feature Gast");
    assert.match(await page.textContent("#elapsed"), /^1:0\d$/);
    assert.equal(await page.textContent("#total"), "3:20", "Gesamtlänge statt Restzeit");
    assert.equal(await page.getAttribute("#open-track", "href"), "https://open.spotify.com/track/t1");
    assert.equal(await page.getAttribute("#open-artist", "href"), "https://open.spotify.com/artist/a1");
  });

  await step("Songtext mit Zeitstempeln, aktuelle Zeile hervorgehoben", async () => {
    await page.waitForFunction(() => document.querySelector("#lyrics-lines li.now")?.textContent === "Zwei", null, { timeout: 5000 });
    assert.deepEqual(await page.$$eval("#lyrics-lines li", (l) => l.map((x) => x.textContent)), ["Eins", "Zwei", "Drei", "♪", "Drei"]);
    assert.match(await page.textContent("#lyrics-note"), /antippen/);
  });

  await step("Genres von MusicBrainz über den Spotify-Link, sortiert, ohne count 0", async () => {
    await waitTags(["indie rock", "modern rock", "garage rock"]);
    assert.equal(await source(), "Genres laut MusicBrainz");
    const gaps = calls.mb.slice(1).map((c, i) => c[0] - calls.mb[i][0]);
    assert(gaps.every((g) => g >= 1000), `MusicBrainz max. 1 Anfrage/s: ${gaps}`);
  });

  await step("Hintergrund aus dem Cover", async () => {
    assert(await page.$eval("#backdrop", (b) => b.classList.contains("on") && b.style.backgroundImage.startsWith('url("data:image/svg')));
  });

  await step("Ähnliche Künstler von ListenBrainz, ohne Künstler des Songs", async () => {
    await page.waitForSelector("#similar:not([hidden])", { timeout: 5000 });
    assert.deepEqual(await page.$$eval("#similar-list a", (l) => l.map((a) => a.textContent)), ["Erste Band", "Zweite Band"]);
    assert.equal(await page.getAttribute("#similar-list a", "href"), "https://open.spotify.com/search/Erste%20Band");
  });

  await step("Alter Cache ohne MusicBrainz-ID: ähnliche Künstler trotzdem", async () => {
    await page.evaluate(() => {
      const c = JSON.parse(localStorage.sg_genre_cache_v3);
      delete c.a1.mbid;
      localStorage.sg_genre_cache_v3 = JSON.stringify(c);
      location.reload();
    });
    await page.waitForSelector("#similar:not([hidden])", { timeout: 10000 });
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.sg_genre_cache_v3).a1.mbid), "M1");
  });

  await step("Steuerung zeigt SVG-Symbole statt Emojis", async () => {
    assert.equal(await page.$$eval(".controls button svg", (l) => l.length), 3);
  });

  await step("Genre antippen: deutsche Beschreibung und verwandte Genres", async () => {
    await page.click("#genres button:text-is('indie rock')");
    await page.waitForFunction(() => document.querySelector("#gd-text").textContent.startsWith("Indie-Rock ist"));
    assert.equal(await page.textContent("#gd-title"), "Indie-Rock");
    assert.equal(await page.getAttribute("#gd-link", "href"), "https://de.wikipedia.org/wiki/Indie-Rock");
    assert.deepEqual(await page.$$eval("#gd-related button", (l) => l.map((b) => b.textContent)), ["Rockmusik", "Punk rock"]);
    await page.screenshot({ path: path.join(__dirname, "screenshot-genre.png") });
    await page.click("dialog .close");
    assert(!(await page.$eval("#genre-dialog", (d) => d.open)));
    const n = calls.wiki.length;
    await page.click("#genres button:text-is('indie rock')");
    await page.waitForFunction(() => document.querySelector("#gd-title").textContent === "Indie-Rock");
    assert.equal(calls.wiki.length, n, "Beschreibung aus dem Cache");
    await page.keyboard.press("Escape");
  });

  await step("Cache: kein zweiter Abruf für denselben Song", async () => {
    const mbBefore = calls.mb.length, artBefore = calls.artist;
    await page.waitForTimeout(5500);
    assert.equal(calls.mb.length, mbBefore);
    assert.equal(calls.artist, artBefore);
  });

  await step("Feature: 1. Künstler ohne Genres, Genres vom 2. Künstler", async () => {
    S.track = "t2";
    await waitTags(["german hip hop"]);
    await page.waitForFunction(() => document.querySelector("#lyrics-note").textContent === "Kein Songtext gefunden.");
    await page.waitForSelector("#similar-empty:not([hidden])", { timeout: 8000 });
    assert.equal(await source(), "Genres laut MusicBrainz");
  });

  await step("Namenssuche (mit „The“), falscher Treffer wird ignoriert", async () => {
    S.track = "t4";
    await waitTags(["synthpop"]);
    // Songtext ohne Zeitstempel: nur anzeigen, keine Knöpfe
    await page.waitForFunction(() => /ohne Zeitangaben/.test(document.querySelector("#lyrics-note").textContent));
    assert.deepEqual(await page.$$eval("#lyrics-lines li", (l) => l.map((x) => x.textContent)), ["Nur Text", "ohne Zeit"]);
    assert.equal(await page.$$eval("#lyrics-lines button", (l) => l.length), 0);
  });

  await step("Apple Music kennt den Song, MusicBrainz kennt den Künstler nicht", async () => {
    S.track = "t5";
    await waitTags(["Hip-Hop/Rap"]);
    assert.equal(await source(), "Genres laut Apple Music");
  });

  await step("Niemand kennt Genres: „Keine Genres hinterlegt“ ohne Fehlertext", async () => {
    S.track = "t3";
    await waitTags(["Keine Genres hinterlegt"]);
    assert.equal(await source(), "");
  });

  await step("MusicBrainz und Apple down: sichtbarer Hinweis, danach automatisch neuer Versuch", async () => {
    await page.evaluate(() => { localStorage.removeItem("sg_genre_cache_v3"); location.reload(); });
    S.track = "t1"; S.mbDown = true; S.appleDown = true;
    const mbStart = calls.mb.length;
    await page.waitForFunction(() => /nicht erreichbar/.test(document.querySelector("#genre-source").textContent), null, { timeout: 15000 });
    assert.match(await source(), /MusicBrainz nicht erreichbar \(Fehler 503\), neuer Versuch gleich\./);
    // Nach dem 503 pausiert MusicBrainz: der 2. Künstler fragt nicht sofort nach.
    await page.waitForTimeout(3000);
    assert.equal(calls.mb.length - mbStart, 1);
    S.mbDown = false; S.appleDown = false;
    await waitTags(["indie rock", "modern rock", "garage rock"], 25000);
    assert.equal(await source(), "Genres laut MusicBrainz");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.sg_genre_cache_v3).a1.mbid), "M1");
  });

  await step("Apple Music zuerst: MusicBrainz nur noch für ähnliche Künstler", async () => {
    await page.evaluate(() => { localStorage.removeItem("sg_genre_cache_v3"); localStorage.removeItem("sg_similar_v1"); location.reload(); });
    S.track = "t1"; S.mbDown = true; S.appleForT1 = true;
    const mbStart = calls.mb.length;
    await waitTags(["Alternative"], 15000);
    assert.equal(await source(), "Genres laut Apple Music");
    assert(await page.isHidden("#similar"));
    S.mbDown = false;
    await page.waitForSelector("#similar:not([hidden])", { timeout: 60000 });
    await waitTags(["Alternative"]);
    assert(!calls.mb.slice(mbStart).some((c) => c[1] === "/ws/2/artist/M1"), "keine MusicBrainz-Genres abgefragt");
    S.appleForT1 = false;
  });

  await step("Apple down: MusicBrainz springt ein, danach ersetzt Apple die Genres", async () => {
    await page.evaluate(() => { localStorage.removeItem("sg_genre_cache_v3"); location.reload(); });
    S.track = "t1"; S.appleDown = true; S.appleForT1 = true;
    await waitTags(["indie rock", "modern rock", "garage rock"], 15000);
    assert.equal(await source(), "Genres laut MusicBrainz");
    S.appleDown = false;
    await waitTags(["Alternative"], 40000);
    assert.equal(await source(), "Genres laut Apple Music");
    S.appleForT1 = false;
  });

  await step("Spotify-Künstlerabfrage mit Fehler bricht nichts ab", async () => {
    await page.evaluate(() => { localStorage.removeItem("sg_genre_cache_v3"); location.reload(); });
    S.spotifyArtist500 = true;
    await waitTags(["indie rock", "modern rock", "garage rock"], 15000);
    assert(await page.isHidden("#error"));
    S.spotifyArtist500 = false;
  });

  await step("„Nichts gefunden“ wird nach einem Tag neu gesucht", async () => {
    await page.evaluate(() => {
      const c = JSON.parse(localStorage.sg_genre_cache_v3);
      c.a1 = { genres: [], source: "MusicBrainz", at: Date.now() - 2 * 86400000 };
      localStorage.sg_genre_cache_v3 = JSON.stringify(c);
      location.reload();
    });
    await waitTags(["indie rock", "modern rock", "garage rock"], 15000);
  });

  await step("Steuerung: Pause, Abspielen, Weiter", async () => {
    await page.click("#playpause");
    await page.waitForSelector("#paused:not([hidden])", { timeout: 3000 });
    assert.equal(await page.getAttribute("#playpause", "aria-label"), "Abspielen");
    await page.click("#playpause");
    await page.waitForSelector("#paused", { state: "hidden", timeout: 3000 });
    await page.click("#next");
    await page.waitForFunction(() => document.querySelector("#title").textContent === "Feature Song", null, { timeout: 3000 });
    await page.click("#prev");
    assert.deepEqual(calls.control, ["PUT /v1/me/player/pause", "PUT /v1/me/player/play", "POST /v1/me/player/next", "POST /v1/me/player/previous"]);
    S.track = "t1";
  });

  await step("Steuerung ohne Premium: Fehlermeldung, kein Absturz", async () => {
    S.controlFail = true;
    await page.click("#next");
    await page.waitForFunction(() => /Premium required/.test(document.querySelector("#error").textContent), null, { timeout: 3000 });
    S.controlFail = false;
  });

  await step("Alte Anmeldung ohne Steuerungs-Recht: Hinweis zum Neuanmelden", async () => {
    await page.evaluate(() => localStorage.setItem("sg_scope", "user-read-currently-playing"));
    const n = calls.control.length;
    await page.click("#next");
    assert.match(await page.textContent("#error"), /abmelden und neu anmelden/);
    assert.equal(calls.control.length, n);
    await page.evaluate(() => localStorage.setItem("sg_scope", "user-read-currently-playing user-modify-playback-state"));
  });

  await step("Spulen: Zeile im Songtext antippen", async () => {
    S.track = "t1"; // die Steuerungs-Tests haben weitergeschaltet
    await page.waitForFunction(() => document.querySelector("#title").textContent === "Erster Song", null, { timeout: 15000 });
    await page.waitForSelector("#lyrics-lines button:text-is('Eins')", { timeout: 5000 });
    const n = calls.control.length;
    await page.click("#lyrics-lines button:text-is('Eins')");
    assert.deepEqual(calls.control.slice(n), ["PUT /v1/me/player/seek?position_ms=500"]);
    assert.equal(await page.textContent("#lyrics-lines li.now"), "Eins");
    assert.equal(await page.textContent("#elapsed"), "0:01");
    assert(await page.isHidden("#error"));
  });

  await step("Spulen: Fortschrittsbalken antippen und ziehen", async () => {
    const box = await page.locator("#bar").boundingBox();
    const y = box.y + box.height / 2;
    let n = calls.control.length;
    await page.mouse.click(box.x + box.width / 2, y);
    await page.waitForTimeout(100);
    assert.deepEqual(calls.control.slice(n), ["PUT /v1/me/player/seek?position_ms=100000"]);
    assert.equal(await page.textContent("#elapsed"), "1:40");
    n = calls.control.length;
    await page.mouse.move(box.x + box.width * 0.1, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.75, y, { steps: 5 });
    assert.equal(await page.textContent("#elapsed"), "2:30", "Zielzeit beim Ziehen");
    assert(await page.$eval("#bar", (b) => b.classList.contains("drag")));
    assert.equal(calls.control.length, n, "erst beim Loslassen spulen");
    await page.mouse.up();
    await page.waitForTimeout(100);
    assert.deepEqual(calls.control.slice(n), ["PUT /v1/me/player/seek?position_ms=150000"]);
    assert.equal(await page.getAttribute("#bar", "aria-valuenow"), "150");
    n = calls.control.length;
    await page.focus("#bar");
    await page.keyboard.press("ArrowLeft");
    await page.waitForTimeout(100);
    assert.match(calls.control[n], /seek\?position_ms=14\d{4}$/);
  });

  await step("401: Token wird erneuert, kein Fehler", async () => {
    S.mode = "401";
    await page.evaluate(() => { localStorage.sg_access_token = "AT1"; });
    for (let t = 0; t < 30 && calls.refresh < 1; t++) await page.waitForTimeout(500);
    assert(calls.refresh >= 1);
    assert(await page.isHidden("#error"));
  });

  await step("204: „Gerade läuft nichts.“", async () => {
    S.mode = "204";
    await page.waitForFunction(() => document.querySelector("#status").textContent === "Gerade läuft nichts.", null, { timeout: 7000 });
    assert(await page.isHidden("#track"));
  });

  await step("Podcast-Hinweis", async () => {
    S.mode = "episode";
    await page.waitForFunction(() => /Podcast/.test(document.querySelector("#status").textContent), null, { timeout: 7000 });
  });

  await step("Danach wieder Song mit Genres aus dem Cache", async () => {
    S.mode = "track"; S.track = "t1";
    await page.waitForSelector("#track:not([hidden])", { timeout: 7000 });
    await waitTags(["indie rock", "modern rock", "garage rock"]);
  });

  await step("500: Fehler sichtbar, letzter Song bleibt", async () => {
    S.mode = "500";
    await page.waitForFunction(() => /Server error \(500\)/.test(document.querySelector("#error").textContent), null, { timeout: 7000 });
    assert(await page.isVisible("#track"));
  });

  await step("429: wartet Retry-After ab", async () => {
    S.mode = "429";
    await page.waitForFunction(() => /2 s/.test(document.querySelector("#error").textContent), null, { timeout: 7000 });
    S.mode = "track";
    await page.waitForTimeout(3000);
    const i = calls.cp.findIndex((c) => c[1] === "429");
    const gap = calls.cp[i + 1][0] - calls.cp[i][0];
    assert(gap >= 1900 && gap < 3000, `Abstand ${gap}`);
    assert(await page.isHidden("#error"));
  });

  await step("Tab versteckt: keine Abfragen, beim Zurückkommen sofort", async () => {
    await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); });
    const n = calls.cp.length;
    await page.waitForTimeout(11000);
    assert.equal(calls.cp.length, n);
    await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); });
    await page.waitForTimeout(300);
    assert.equal(calls.cp.length, n + 1);
  });

  await step("Neu laden: bleibt angemeldet", async () => {
    await page.reload();
    await page.waitForSelector("#track:not([hidden])");
  });

  await step("Screenshot Handy", async () => {
    await page.waitForSelector("#similar:not([hidden])", { timeout: 8000 });
    await page.screenshot({ path: path.join(__dirname, "screenshot-mobile.png"), fullPage: true });
  });

  await step("Abmelden löscht Tokens und Genre-Cache", async () => {
    await page.click("#logout");
    assert(await page.isVisible("#login-view"));
    const ls = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("sg_")));
    assert.deepEqual(ls, []);
  });

  await step("PWA-Dateien über relative Pfade erreichbar", async () => {
    for (const f of ["manifest.json", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png", "icons/icon.svg"]) {
      assert.equal((await page.request.get(BASE + f)).status(), 200, f);
    }
  });

  assert.deepEqual(errors, [], "keine JavaScript-Fehler");
  console.log("ALLE TESTS OK");
  await browser.close();
  server.close();
})().catch((e) => { console.error("FEHLER:", e); process.exit(1); });
