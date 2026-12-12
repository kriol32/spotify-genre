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
const COVER = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><rect width="9" height="9" fill="#a33"/></svg>');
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

  const S = { mode: "track", track: "t1", mbDown: false, appleDown: false, spotifyArtist500: false };
  const calls = { cp: [], artist: 0, refresh: 0, mb: [], apple: 0 };
  let challenge;

  await ctx.route("https://accounts.spotify.com/authorize*", (r) => {
    const u = new URL(r.request().url());
    assert.equal(u.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(u.searchParams.get("scope"), "user-read-currently-playing");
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
    r.fulfill({ json: { access_token: `AT${tokenN}`, refresh_token: b.get("grant_type") === "authorization_code" ? "RT" : undefined, expires_in: 3600 } });
  });
  await ctx.route("https://api.spotify.com/v1/**", (r) => {
    const url = r.request().url();
    const auth = r.request().headers().authorization;
    if (url.includes("/artists/")) {
      calls.artist++;
      if (S.spotifyArtist500) return r.fulfill({ status: 500, json: { error: { status: 500, message: "kaputt" } } });
      return r.fulfill({ json: artistObj(url.split("/artists/")[1]) }); // Dev Mode 2026: kein genres-Feld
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
    const results = term === "Leer Apple Song"
      ? [{ artistName: "Andere", trackName: "x", primaryGenreName: "Pop" }, { artistName: "Leer", trackName: "Apple Song", primaryGenreName: "Hip-Hop/Rap" }]
      : [];
    r.fulfill({ json: { resultCount: results.length, results }, headers: { "Access-Control-Allow-Origin": "*" } });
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
    assert.match(await page.textContent("#remaining"), /^-2:\d\d$/);
    assert.equal(await page.getAttribute("#open-track", "href"), "https://open.spotify.com/track/t1");
    assert.equal(await page.getAttribute("#open-artist", "href"), "https://open.spotify.com/artist/a1");
  });

  await step("Genres von MusicBrainz über den Spotify-Link, sortiert, ohne count 0", async () => {
    await waitTags(["indie rock", "modern rock", "garage rock"]);
    assert.equal(await source(), "Genres laut MusicBrainz");
    const gaps = calls.mb.slice(1).map((c, i) => c[0] - calls.mb[i][0]);
    assert(gaps.every((g) => g >= 1000), `MusicBrainz max. 1 Anfrage/s: ${gaps}`);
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
    assert.equal(await source(), "Genres laut MusicBrainz");
  });

  await step("Namenssuche (mit „The“), falscher Treffer wird ignoriert", async () => {
    S.track = "t4";
    await waitTags(["synthpop"]);
  });

  await step("Apple Music als letzte Quelle", async () => {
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

  await step("Pause wird angezeigt", async () => {
    S.mode = "paused";
    await page.waitForSelector("#paused:not([hidden])", { timeout: 7000 });
    S.mode = "track";
  });

  await step("401: Token wird erneuert, kein Fehler", async () => {
    S.mode = "401";
    await page.evaluate(() => { localStorage.sg_access_token = "AT1"; });
    await page.waitForTimeout(5500);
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

  await step("Screenshot Handy", () => page.screenshot({ path: path.join(__dirname, "screenshot-mobile.png"), fullPage: true }));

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
