"use strict";

const POLL_MS = 5000;
const API = "https://api.spotify.com/v1";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const AUTH_URL = "https://accounts.spotify.com/authorize";
const STORE = { access: "sg_access_token", refresh: "sg_refresh_token", expires: "sg_expires_at",
                verifier: "sg_pkce_verifier", state: "sg_pkce_state", scope: "sg_scope" };

const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* privater Modus: dann eben nur im Speicher */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* egal */ } },
};

// ---------- PKCE-Login ----------

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomString(len) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

async function login() {
  const verifier = randomString(64);
  const state = randomString(16);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  store.set(STORE.verifier, verifier);
  store.set(STORE.state, state);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    scope: SCOPES,
    redirect_uri: REDIRECT_URI,
    code_challenge_method: "S256",
    code_challenge: challenge,
    state,
  });
  location.assign(`${AUTH_URL}?${params}`);
}

function saveTokens(data) {
  store.set(STORE.access, data.access_token);
  // Spotify schickt nicht immer einen neuen Refresh-Token mit, dann den alten behalten.
  if (data.refresh_token) store.set(STORE.refresh, data.refresh_token);
  store.set(STORE.expires, String(Date.now() + data.expires_in * 1000));
  if (data.scope) store.set(STORE.scope, data.scope);
}

function clearTokens() {
  for (const k of Object.values(STORE)) store.del(k);
}

async function tokenRequest(body) {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...body }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error_description || data.error || `Anmeldung fehlgeschlagen (${res.status})`);
    err.authFailed = res.status === 400 || res.status === 401;
    throw err;
  }
  saveTokens(data);
}

// Nach der Rückkehr von Spotify: ?code=... gegen Tokens tauschen.
async function handleRedirect() {
  const params = new URLSearchParams(location.search);
  if (!params.has("code") && !params.has("error")) return;
  history.replaceState(null, "", location.pathname); // Code aus der Adresszeile entfernen

  if (params.get("error")) throw new Error(`Spotify-Anmeldung abgebrochen: ${params.get("error")}`);
  const verifier = store.get(STORE.verifier);
  if (!verifier || params.get("state") !== store.get(STORE.state)) {
    throw new Error("Anmeldung ungültig (state passt nicht). Bitte erneut anmelden.");
  }
  store.del(STORE.verifier);
  store.del(STORE.state);
  await tokenRequest({
    grant_type: "authorization_code",
    code: params.get("code"),
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  });
}

let refreshing = null;
function refreshToken() {
  // Mehrere gleichzeitige 401er sollen nur einen Refresh auslösen.
  refreshing ??= (async () => {
    const rt = store.get(STORE.refresh);
    if (!rt) { const e = new Error("Nicht angemeldet"); e.authFailed = true; throw e; }
    await tokenRequest({ grant_type: "refresh_token", refresh_token: rt });
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// ---------- API ----------

class RateLimited extends Error {
  constructor(seconds) { super(`Zu viele Anfragen, neuer Versuch in ${seconds} s`); this.seconds = seconds; }
}

async function api(path, method = "GET", retried = false) {
  if (Number(store.get(STORE.expires)) - Date.now() < 60_000) await refreshToken();
  const res = await fetch(API + path, { method, headers: { Authorization: `Bearer ${store.get(STORE.access)}` } });

  if (res.status === 401 && !retried) { await refreshToken(); return api(path, method, true); }
  // Retry-After ist nur lesbar, wenn Spotify den Header per CORS freigibt, sonst 30 s Pause.
  if (res.status === 429) throw new RateLimited(Number(res.headers.get("Retry-After")) || 30);
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error?.message ? `${data.error.message} (${res.status})` : `Spotify-Fehler ${res.status}`);
    err.authFailed = res.status === 401;
    throw err;
  }
  return data;
}

// ---------- Genres ----------
//
// Reihenfolge pro Song:
//   1. Apple Music (iTunes-Suche): Genre des Songs, z. B. „Hip-Hop/Rap“
//   2. Nur wenn Apple nichts findet oder hakt, für jeden Künstler nacheinander:
//      Spotify (liefert Apps im Development Mode seit 2026 meist keine Genres mehr), dann MusicBrainz
// Die MusicBrainz-ID braucht es trotzdem für „ähnliche Künstler“ (siehe artistMbid).
// Treffer werden 30 Tage gecacht, „nichts gefunden“ nur 1 Tag, Fehler gar nicht.

const MB = "https://musicbrainz.org/ws/2";
const ITUNES = "https://itunes.apple.com/search";
const DAY = 86_400_000;
const GENRE_KEY = "sg_genre_cache_v3";
for (const old of ["sg_genre_cache", "sg_genre_cache_v2"]) store.del(old);

const genreCache = (() => {
  try { return JSON.parse(store.get(GENRE_KEY)) || {}; } catch { return {}; }
})();

function cached(key) {
  const e = genreCache[key];
  if (!e) return null;
  const ttl = e.genres.length ? 30 * DAY : DAY;
  return Date.now() - e.at < ttl ? e : null;
}

// mbid: MusicBrainz-ID des Künstlers, falls bekannt (für „ähnliche Künstler“).
function remember(key, genres, source, mbid = null) {
  genreCache[key] = { genres, source, mbid, at: Date.now() };
  store.set(GENRE_KEY, JSON.stringify(genreCache));
}

class SourceDown extends Error {}

async function getJson(url) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout?.(10_000) });
  } catch {
    throw new SourceDown("keine Verbindung");
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new SourceDown(`Fehler ${res.status}`);
  return res.json();
}

// MusicBrainz erlaubt höchstens 1 Anfrage pro Sekunde, sonst antwortet es mit 503.
// Nach einem Fehler pausieren alle MusicBrainz-Anfragen (15 s, dann 30, 60, höchstens 2 min),
// damit weitere Künstler und Neuversuche den Server nicht sofort wieder treffen.
let mbNext = 0;
let mbPauseUntil = 0;
let mbBackoff = 0;
let mbLastError = "";
async function mb(path) {
  if (Date.now() < mbPauseUntil) throw new SourceDown(mbLastError);
  const wait = mbNext - Date.now();
  mbNext = Math.max(Date.now(), mbNext) + 1100;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  try {
    const data = await getJson(`${MB}${path}${path.includes("?") ? "&" : "?"}fmt=json`);
    mbBackoff = 0;
    return data;
  } catch (err) {
    if (err instanceof SourceDown) {
      mbBackoff = Math.min(Math.max(mbBackoff * 2, 15_000), 120_000);
      mbPauseUntil = Date.now() + mbBackoff;
      mbLastError = err.message;
    }
    throw err;
  }
}

const norm = (s) => (s || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/^the /, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

async function spotifyGenres(artist) {
  try {
    // Nur Einzelabfrage: „Get Several Artists“ gibt es seit Feb. 2026 nicht mehr.
    const data = await api(`/artists/${encodeURIComponent(artist.id)}`);
    return data?.genres || [];
  } catch (err) {
    if (err.authFailed) throw err;
    return []; // Spotify-Genres sind nur ein Bonus, MusicBrainz versucht es danach
  }
}

async function findMbid(artist) {
  // Zuerst exakt über den Spotify-Link, den MusicBrainz beim Künstler hinterlegt hat.
  const link = await mb(`/url?resource=${encodeURIComponent(`https://open.spotify.com/artist/${artist.id}`)}&inc=artist-rels`);
  let mbid = link?.relations?.find((r) => r.artist)?.artist.id;
  // Sonst per Name, aber nur bei gleichem Namen, damit kein falscher Künstler erscheint.
  if (!mbid && artist.name) {
    const q = `artist:"${artist.name.replace(/["\\]/g, " ")}"`;
    const found = await mb(`/artist?query=${encodeURIComponent(q)}&limit=5`);
    mbid = found?.artists?.find((a) => a.score >= 90 && norm(a.name) === norm(artist.name))?.id;
  }
  return mbid || null;
}

async function musicBrainzGenres(artist) {
  const mbid = await findMbid(artist);
  if (!mbid) return { genres: [], mbid: null };
  const info = await mb(`/artist/${mbid}?inc=genres`);
  const genres = (info?.genres || [])
    .filter((g) => g.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)
    .map((g) => g.name);
  return { genres, mbid };
}

async function appleGenres(item) {
  const artist = item.artists?.[0]?.name || "";
  const params = new URLSearchParams({ term: `${artist} ${item.name}`, entity: "song", limit: "10" });
  const data = await getJson(`${ITUNES}?${params}`);
  const hit = data?.results?.find((r) => norm(r.artistName).includes(norm(artist)) && r.primaryGenreName);
  return hit ? [hit.primaryGenreName] : [];
}

// Liefert { genres, source, error }. error heißt: Quelle nicht erreichbar, bald neu versuchen.
async function findGenres(item) {
  let error = null;
  const trackKey = `track:${item.id || item.uri}`;
  let hit = cached(trackKey);
  if (!hit) {
    try {
      hit = { genres: await appleGenres(item), source: "Apple Music" };
      remember(trackKey, hit.genres, hit.source);
    } catch (err) {
      if (!(err instanceof SourceDown)) throw err;
      error = `Apple Music nicht erreichbar (${err.message})`;
    }
  }
  if (hit?.genres.length) return hit;

  // Notfall: Apple kennt den Song nicht oder antwortet nicht.
  // retry: Apple hakte nur. Später Apple noch einmal fragen, dessen Genre ersetzt dann dieses.
  const appleDown = Boolean(error);
  const artists = (item.artists || []).filter((a) => a.id).slice(0, 3);
  for (const artist of artists) {
    const hit = cached(artist.id);
    if (hit) {
      if (hit.genres.length) return { ...hit, retry: appleDown };
      continue;
    }
    let genres = await spotifyGenres(artist);
    let source = "Spotify";
    let mbid = null;
    if (!genres.length) {
      try {
        ({ genres, mbid } = await musicBrainzGenres(artist));
        source = "MusicBrainz";
      } catch (err) {
        if (!(err instanceof SourceDown)) throw err;
        error = `MusicBrainz nicht erreichbar (${err.message})`;
        continue; // nicht cachen
      }
    }
    remember(artist.id, genres, source, mbid);
    if (genres.length) return { genres, source, retry: appleDown };
  }
  return { genres: [], source: null, error };
}

// ---------- Ähnliche Künstler (ListenBrainz, ohne API-Key) ----------
// Spotifys „Related Artists“ ist für neue Apps gesperrt, daher die freie ListenBrainz-Ähnlichkeit.

const LB_SIMILAR = "https://labs.api.listenbrainz.org/similar-artists/json";
const LB_ALGORITHM = "session_based_days_9000_session_300_contribution_5_threshold_15_limit_50_skip_30";
const SIMILAR_KEY = "sg_similar_v1";
const similarCache = (() => {
  try { return JSON.parse(store.get(SIMILAR_KEY)) || {}; } catch { return {}; }
})();

async function similarArtists(mbid) {
  const hit = similarCache[mbid];
  if (hit && Date.now() - hit.at < 7 * DAY) return hit.list;
  const params = new URLSearchParams({ artist_mbids: mbid, algorithm: LB_ALGORITHM });
  const data = await getJson(`${LB_SIMILAR}?${params}`);
  const list = (Array.isArray(data) ? data : [])
    .filter((a) => a.name && a.artist_mbid !== mbid)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((a) => a.name);
  similarCache[mbid] = { list, at: Date.now() };
  store.set(SIMILAR_KEY, JSON.stringify(similarCache));
  return list;
}

const mbidCache = {}; // Spotify-Artist-ID -> MusicBrainz-ID (oder null), für Künstler ohne Genre-Eintrag

async function artistMbid(artists) {
  const known = artists.map((a) => genreCache[a.id]?.mbid).find(Boolean);
  if (known) return known;
  const first = artists[0];
  if (!first) return null;
  const entry = genreCache[first.id];
  if (entry?.source === "MusicBrainz" && "mbid" in entry) return entry.mbid; // MusicBrainz kennt ihn nicht
  if (first.id in mbidCache) return mbidCache[first.id];
  // Kein oder alter Eintrag (z. B. Genres kamen von Apple, weil MusicBrainz kurz nicht antwortete).
  const mbid = await findMbid(first);
  mbidCache[first.id] = mbid;
  if (entry) { entry.mbid = mbid; store.set(GENRE_KEY, JSON.stringify(genreCache)); }
  return mbid;
}

// true = erledigt (mit oder ohne Treffer), false = Quelle nicht erreichbar, später neu versuchen.
async function loadSimilar(item) {
  let list = [];
  try {
    const mbid = await artistMbid((item.artists || []).filter((a) => a.id));
    if (mbid) list = await similarArtists(mbid);
  } catch {
    return false; // Bereich bleibt ausgeblendet, nächster Durchlauf versucht es erneut
  }
  const own = new Set((item.artists || []).map((a) => norm(a.name)));
  list = list.filter((name) => !own.has(norm(name)));
  $("similar-list").replaceChildren(...list.map((name) => {
    const a = document.createElement("a");
    a.href = `https://open.spotify.com/search/${encodeURIComponent(name)}`;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = name;
    const li = document.createElement("li");
    li.append(a);
    return li;
  }));
  $("similar-empty").hidden = list.length > 0;
  $("similar").hidden = false;
  return true;
}

// ---------- Genre-Erklärung (Wikipedia + Wikidata, ohne API-Key) ----------

const INFO_KEY = "sg_genre_info_v2";
store.del("sg_genre_info_v1"); // v1 fand teils falsche Artikel
const infoCache = (() => {
  try { return JSON.parse(store.get(INFO_KEY)) || {}; } catch { return {}; }
})();

const wiki = (lang, params) => getJson(`https://${lang}.wikipedia.org/w/api.php?${new URLSearchParams({ action: "query", format: "json", origin: "*", redirects: "1", ...params })}`);
const wikidata = (params) => getJson(`https://www.wikidata.org/w/api.php?${new URLSearchParams({ action: "wbgetentities", format: "json", origin: "*", ...params })}`);
const EXTRACT = { prop: "extracts|info", exintro: "1", explaintext: "1", exsentences: "3", inprop: "url" };
const MUSIC_GENRE = "Q188451"; // „Musikrichtung“ an sich ist kein hilfreicher Tipp

// Sucht das Genre bei Wikidata und nimmt nur Treffer, die dort wirklich als Musikgenre geführt sind.
// So landet z. B. „Deutschrap“ bei „Deutscher Hip-Hop“ statt bei einer zufälligen Sängerin.
const isGenre = (e) => (e?.claims?.P31 || []).some((c) => c.mainsnak?.datavalue?.value?.id === MUSIC_GENRE);
const label = (e) => e?.labels?.de?.value || e?.labels?.en?.value;

async function genreInfo(name) {
  const key = name.toLowerCase();
  if (infoCache[key]) return infoCache[key];

  const term = name.split("/")[0].trim(); // Apple liefert z. B. „Hip-Hop/Rap“
  let entity = null;
  for (const language of ["en", "de"]) {
    const found = await wikidata({ action: "wbsearchentities", search: term, language, uselang: language, type: "item", limit: "7" });
    const ids = (found?.search || []).map((r) => r.id);
    if (!ids.length) continue;
    const ents = (await wikidata({ ids: ids.join("|"), props: "claims|sitelinks|labels", languages: "de|en" }))?.entities || {};
    entity = ids.map((id) => ents[id]).find(isGenre);
    if (entity) break;
  }

  let info = { title: label(entity) || name, text: null, url: null, related: [] };
  if (entity) {
    // Deutscher Wikipedia-Artikel, sonst der englische.
    const [lang, title] = entity.sitelinks?.dewiki ? ["de", entity.sitelinks.dewiki.title]
      : entity.sitelinks?.enwiki ? ["en", entity.sitelinks.enwiki.title] : [];
    if (title) {
      const page = Object.values((await wiki(lang, { ...EXTRACT, titles: title }))?.query?.pages || {})[0];
      if (page?.extract) info = { ...info, title: page.title, text: page.extract, url: page.fullurl };
    }
    // Verwandte Genres: übergeordnete Genres, Einflüsse und daraus entstandene Genres.
    const ids = [...new Set(["P279", "P737", "P4969"]
      .flatMap((p) => entity.claims?.[p] || [])
      .map((c) => c.mainsnak?.datavalue?.value?.id)
      .filter((id) => id && id !== MUSIC_GENRE))].slice(0, 10);
    if (ids.length) {
      const rel = (await wikidata({ ids: ids.join("|"), props: "labels|claims", languages: "de|en" }))?.entities || {};
      info.related = ids.map((id) => rel[id]).filter(isGenre).map(label).filter(Boolean).slice(0, 8);
    }
  }
  infoCache[key] = info;
  store.set(INFO_KEY, JSON.stringify(infoCache));
  return info;
}

let openGenreName = null;
async function openGenre(name) {
  openGenreName = name;
  $("gd-title").textContent = name;
  $("gd-text").textContent = "Lade Beschreibung …";
  $("gd-link").hidden = true;
  $("gd-related-box").hidden = true;
  if (!$("genre-dialog").open) $("genre-dialog").showModal();
  let info;
  try {
    info = await genreInfo(name);
  } catch {
    info = { title: name, text: "Wikipedia ist gerade nicht erreichbar. Bitte später noch einmal antippen.", url: null, related: [] };
  }
  if (openGenreName !== name) return; // inzwischen ein anderes Genre angetippt
  $("gd-title").textContent = info.title;
  $("gd-text").textContent = info.text || "Zu diesem Genre gibt es keine Beschreibung.";
  if (info.url?.startsWith("https://")) { $("gd-link").href = info.url; $("gd-link").hidden = false; }
  $("gd-related").replaceChildren(...info.related.map(genreChip));
  $("gd-related-box").hidden = !info.related.length;
}

function genreChip(name) {
  const li = document.createElement("li");
  li.className = "tag";
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = name;
  b.addEventListener("click", () => openGenre(name));
  li.append(b);
  return li;
}

// ---------- Steuerung (Spotify Premium) ----------

// Eigene SVG-Symbole statt Emojis, die je nach Handy bunt oder anders aussehen.
const svg = (path) => `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" fill="currentColor"><path d="${path}"/></svg>`;
const ICON = {
  play: svg("M8 5v14l11-7z"),
  pause: svg("M6 5h4v14H6zM14 5h4v14h-4z"),
  prev: svg("M6 5h2v14H6zM20 5v14L9 12z"),
  next: svg("M16 5h2v14h-2zM4 5v14l11-7z"),
};

const CONTROL = {
  prev: ["POST", "/me/player/previous"],
  next: ["POST", "/me/player/next"],
  play: ["PUT", "/me/player/play"],
  pause: ["PUT", "/me/player/pause"],
};

async function playerCommand(method, path) {
  if (!(store.get(STORE.scope) || "").includes("user-modify-playback-state")) {
    return showError("Für die Steuerung bitte einmal abmelden und neu anmelden, damit Spotify sie freigibt.");
  }
  try {
    await api(path, method);
    showError("");
  } catch (err) {
    if (err.authFailed) throw err;
    return showError(`Steuerung nicht möglich: ${err.message}`);
  }
  setTimeout(tick, 400); // gleich den neuen Stand zeigen
}

const control = (action) => playerCommand(CONTROL[action][0], CONTROL[action][1]);
const sessionExpired = () => { logout(); showError("Sitzung abgelaufen, bitte neu anmelden."); };

// ---------- Anzeige ----------

function show(view) {
  $("login-view").hidden = view !== "login";
  $("player-view").hidden = view !== "player";
  $("logout").hidden = view !== "player";
}

function showError(msg) {
  $("error").textContent = msg || "";
  $("error").hidden = !msg;
}

function showStatus(msg) {
  $("track").hidden = true;
  progress = null;
  $("status").textContent = msg;
  lastKey = null;
  genresFor = null;
  $("backdrop").classList.remove("on");
  $("similar").hidden = true;
  similarFor = null;
  genreRetryAt = 0;
  $("lyrics").hidden = true;
  lyricsFor = null;
  lyricLines = [];
}

function renderGenres({ genres, source, error }) {
  const list = $("genres");
  list.replaceChildren();
  $("genre-source").textContent = error ? `${error}, neuer Versuch gleich.`
    : genres.length ? `Genres laut ${source}` : "";
  if (!genres.length) {
    const li = document.createElement("li");
    li.textContent = genres === LOADING ? "Suche Genres …" : "Keine Genres hinterlegt";
    list.append(li);
    return;
  }
  list.append(...genres.map(genreChip));
}

let lastKey = null; // verhindert unnötiges Neuzeichnen und Flackern
const LOADING = [];
let genresFor = null; // Song, dessen Genres gerade angezeigt werden
let genreRetryAt = 0;
let similarFor = null; // Song, für den die ähnlichen Künstler geladen sind // > 0: letzte Suche scheiterte an einer Quelle, ab dann neu versuchen

// Fortschritt: Spotify liefert ihn nur alle 5 s, dazwischen rechnen wir lokal weiter.
let progress = null;

function formatTime(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

let dragMs = null; // Position, während der Balken gezogen wird

function elapsedNow() {
  const { base, at, duration, playing } = progress;
  return Math.min(duration, base + (playing ? Date.now() - at : 0));
}

function renderProgress() {
  $("progress").hidden = !progress;
  if (!progress) return;
  const elapsed = dragMs ?? elapsedNow();
  const pct = `${(elapsed / progress.duration) * 100}%`;
  $("bar-fill").style.width = pct;
  $("bar-knob").style.left = pct;
  $("bar-knob").dataset.time = formatTime(elapsed);
  $("elapsed").textContent = formatTime(elapsed);
  $("total").textContent = formatTime(progress.duration);
  const bar = $("bar");
  bar.setAttribute("aria-valuemin", 0);
  bar.setAttribute("aria-valuemax", Math.round(progress.duration / 1000));
  bar.setAttribute("aria-valuenow", Math.round(elapsed / 1000));
  bar.setAttribute("aria-valuetext", `${formatTime(elapsed)} von ${formatTime(progress.duration)}`);
  highlightLyrics(elapsedNow());
}
setInterval(() => { if (!document.hidden) renderProgress(); }, 500);

async function seekTo(ms) {
  if (!progress) return;
  ms = Math.round(Math.min(Math.max(0, ms), progress.duration - 1000));
  // Sofort anzeigen, Spotify meldet die neue Position erst beim nächsten Abruf.
  Object.assign(progress, { base: ms, at: Date.now() });
  lyricsTouchedAt = 0;
  renderProgress();
  await playerCommand("PUT", `/me/player/seek?position_ms=${ms}`);
}

{
  const bar = $("bar");
  const posAt = (e) => {
    const r = bar.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * progress.duration;
  };
  const stop = () => { dragMs = null; bar.classList.remove("drag"); };
  bar.addEventListener("pointerdown", (e) => {
    if (!progress) return;
    bar.setPointerCapture(e.pointerId);
    bar.classList.add("drag");
    dragMs = posAt(e);
    renderProgress();
  });
  bar.addEventListener("pointermove", (e) => {
    if (dragMs === null) return;
    dragMs = posAt(e);
    renderProgress();
  });
  bar.addEventListener("pointerup", () => {
    if (dragMs === null) return;
    const ms = dragMs;
    stop();
    seekTo(ms).catch(sessionExpired);
  });
  bar.addEventListener("pointercancel", () => { stop(); renderProgress(); });
  bar.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -5000, ArrowRight: 5000, ArrowDown: -5000, ArrowUp: 5000 }[e.key];
    if (!step || !progress) return;
    e.preventDefault();
    seekTo(elapsedNow() + step).catch(sessionExpired);
  });
}

// ---------- Songtext (LRCLIB, ohne API-Key) ----------
//
// Spotify gibt eigenen Apps keine Lyrics. LRCLIB liefert Zeilen mit Zeitstempel („[01:02.50] Text“).

const LRCLIB = "https://lrclib.net/api";
let lyricsFor = null; // Song, dessen Songtext angezeigt wird
let lyricLines = []; // [{ ms, el }] bei Text mit Zeitstempeln
let lyricNow = -1;
let lyricsTouchedAt = 0; // wann zuletzt selbst gescrollt wurde

function parseLrc(text) {
  const lines = [];
  for (const raw of text.split("\n")) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const words = raw.replace(/\[[^\]]*\]/g, "").trim();
    for (const m of stamps) lines.push({ ms: Math.round((Number(m[1]) * 60 + Number(m[2])) * 1000), text: words || "♪" });
  }
  return lines.sort((a, b) => a.ms - b.ms);
}

async function fetchLyrics(item) {
  const artist = item.artists?.[0]?.name || "";
  const secs = Math.round(item.duration_ms / 1000);
  const q = new URLSearchParams({ artist_name: artist, track_name: item.name || "", album_name: item.album?.name || "", duration: secs });
  // 400 z. B. bei leerem Albumnamen: dann einfach über die Suche weiter.
  const exact = await getJson(`${LRCLIB}/get?${q}`).catch(() => null);
  if (exact) return exact;
  // Kein exakter Treffer (z. B. anderer Albumname): Suche, nur Treffer mit passender Länge.
  const found = await getJson(`${LRCLIB}/search?${new URLSearchParams({ artist_name: artist, track_name: item.name || "" })}`) || [];
  const fits = found.filter((r) => Math.abs(r.duration - secs) <= 3);
  return fits.find((r) => r.syncedLyrics) || fits.find((r) => r.plainLyrics || r.instrumental) || null;
}

async function loadLyrics(item, trackId) {
  $("lyrics").hidden = false;
  $("lyrics-lines").replaceChildren();
  $("lyrics-note").textContent = "Suche Songtext …";
  lyricLines = [];
  lyricNow = -1;
  let r;
  try {
    r = await fetchLyrics(item);
  } catch {
    if (lyricsFor !== trackId) return;
    $("lyrics-note").textContent = "Songtext gerade nicht erreichbar, neuer Versuch gleich.";
    setTimeout(() => { if (lyricsFor === trackId) lyricsFor = null; }, 30_000);
    return;
  }
  if (lyricsFor !== trackId) return; // inzwischen läuft ein anderer Song

  const synced = r?.syncedLyrics ? parseLrc(r.syncedLyrics) : [];
  const plain = synced.length ? [] : (r?.plainLyrics || "").split("\n");
  $("lyrics-note").textContent = r?.instrumental ? "Instrumental, kein Songtext."
    : synced.length ? "Zeile antippen, um dorthin zu springen. Quelle: LRCLIB"
    : plain.join("").trim() ? "Quelle: LRCLIB (ohne Zeitangaben)" : "Kein Songtext gefunden.";
  lyricLines = synced.map(({ ms, text }) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.addEventListener("click", () => seekTo(ms).catch(sessionExpired));
    const li = document.createElement("li");
    li.append(b);
    return { ms, el: li };
  });
  $("lyrics-lines").replaceChildren(...lyricLines.map((l) => l.el), ...plain.map((text) => {
    const li = document.createElement("li");
    li.textContent = text || "\u00a0";
    return li;
  }));
  $("lyrics-lines").scrollTop = 0;
  if (progress) highlightLyrics(elapsedNow());
}

function highlightLyrics(ms) {
  let i = lyricLines.length - 1;
  while (i >= 0 && lyricLines[i].ms > ms) i--;
  if (i !== lyricNow) {
    lyricLines[lyricNow]?.el.classList.remove("now");
    lyricLines[i]?.el.classList.add("now");
    lyricNow = i;
  }
  // Nach eigenem Scrollen 4 s Ruhe, dann wieder zur aktuellen Zeile.
  const box = $("lyrics-lines");
  const li = lyricLines[Math.max(i, 0)]?.el;
  if (!li || Date.now() - lyricsTouchedAt < 4000 || $("lyrics").hidden) return;
  const top = li.offsetTop - box.clientHeight / 2 + li.offsetHeight / 2;
  if (Math.abs(box.scrollTop - top) > 2) box.scrollTo({ top, behavior: "smooth" });
}

for (const ev of ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"]) {
  $("lyrics-lines").addEventListener(ev, () => { lyricsTouchedAt = Date.now(); }, { passive: true });
}

function setLink(id, url) {
  const a = $(id);
  if (!url?.startsWith("https://")) url = null; // nur echte Web-Links, nie javascript: o. Ä.
  a.hidden = !url;
  if (url) a.href = url;
}

async function update() {
  const data = await api("/me/player/currently-playing?additional_types=episode");
  const item = data?.item;

  if (!data || (!item && data.currently_playing_type !== "episode")) {
    return showStatus(data?.currently_playing_type === "ad" ? "Gerade läuft Werbung." : "Gerade läuft nichts.");
  }
  if (data.currently_playing_type === "episode" || item?.type === "episode") {
    const name = item?.name ? `„${item.name}“` : "eine Podcast-Folge";
    const show = item?.show?.name ? ` aus „${item.show.name}“` : "";
    return showStatus(`Gerade läuft ${name}${show}. Podcasts haben keine Genres.`);
  }

  progress = item.duration_ms > 0 && typeof data.progress_ms === "number"
    ? { base: data.progress_ms, at: Date.now(), duration: item.duration_ms, playing: data.is_playing !== false }
    : null;
  renderProgress();

  const trackId = item.id || item.uri;
  const key = `${trackId}|${data.is_playing}`;
  if (key !== lastKey) {
    const artist = item.artists?.[0];
    $("title").textContent = item.name || "Unbekannter Titel";
    $("artist").textContent = (item.artists || []).map((a) => a.name).join(", ") || "Unbekannter Künstler";
    const playing = data.is_playing !== false;
    $("paused").hidden = playing;
    $("playpause").innerHTML = playing ? ICON.pause : ICON.play;
    $("playpause").setAttribute("aria-label", playing ? "Pause" : "Abspielen");
    $("playpause").dataset.action = playing ? "pause" : "play";
    const img = item.album?.images?.[0]?.url;
    if (img) $("cover").src = img; else $("cover").removeAttribute("src");
    $("backdrop").style.backgroundImage = img ? `url(${JSON.stringify(img)})` : "";
    $("backdrop").classList.toggle("on", Boolean(img));
    $("cover").alt = item.album?.name ? `Cover von ${item.album.name}` : "";
    setLink("open-track", item.external_urls?.spotify);
    setLink("open-artist", artist?.external_urls?.spotify);
    $("status").textContent = "";
    $("track").hidden = false;
    lastKey = key;
  }

  if (lyricsFor !== trackId) {
    lyricsFor = trackId;
    loadLyrics(item, trackId);
  }

  const retry = genreRetryAt && Date.now() >= genreRetryAt;
  if (genresFor !== trackId || retry) {
    if (genresFor !== trackId) {
      renderGenres({ genres: LOADING });
      $("similar").hidden = true;
      similarFor = null;
    }
    genresFor = trackId;
    genreRetryAt = 0;
    try {
      const result = await findGenres(item);
      renderGenres(result);
      if (result.error || result.retry) genreRetryAt = Math.max(Date.now() + 15_000, mbPauseUntil);
    } catch (err) {
      genresFor = null; // z. B. Anmeldung abgelaufen: beim nächsten Mal komplett neu
      throw err;
    }
  }

  // Ähnliche Künstler unabhängig von den Genres, mit eigenem neuen Versuch, falls eine Quelle hakt.
  if (similarFor !== trackId && !genreRetryAt && Date.now() >= mbPauseUntil) {
    if (await loadSimilar(item)) similarFor = trackId;
  }
}

// ---------- Polling ----------

let timer = null;
let running = false;

function schedule(ms) {
  clearTimeout(timer);
  timer = document.hidden ? null : setTimeout(tick, ms);
}

async function tick() {
  if (running || document.hidden) return;
  running = true;
  let next = POLL_MS;
  try {
    await update();
    showError("");
  } catch (err) {
    if (err.authFailed) { logout(); showError("Sitzung abgelaufen, bitte neu anmelden."); running = false; return; }
    if (err instanceof RateLimited) next = err.seconds * 1000;
    showError(err instanceof TypeError ? "Keine Verbindung zu Spotify. Neuer Versuch gleich." : err.message);
  } finally {
    running = false;
  }
  if (store.get(STORE.refresh)) schedule(next);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) { clearTimeout(timer); timer = null; }
  else if (store.get(STORE.refresh) && !timer) tick();
});

function logout() {
  clearTimeout(timer);
  timer = null;
  clearTokens();
  // Abmelden setzt auch den Genre-Cache zurück.
  for (const [key, cache] of [[GENRE_KEY, genreCache], [SIMILAR_KEY, similarCache], [INFO_KEY, infoCache]]) {
    store.del(key);
    for (const k of Object.keys(cache)) delete cache[k];
  }
  showStatus("");
  show("login");
}

// ---------- Start ----------

$("login").addEventListener("click", () => login().catch((e) => showError(e.message)));
$("logout").addEventListener("click", () => { logout(); showError(""); });
$("prev").innerHTML = ICON.prev;
$("next").innerHTML = ICON.next;
$("playpause").innerHTML = ICON.pause;
for (const id of ["prev", "next", "playpause"]) {
  $(id).addEventListener("click", (e) => {
    const action = id === "playpause" ? e.currentTarget.dataset.action || "pause" : id;
    control(action).catch(sessionExpired);
  });
}

(async () => {
  try {
    await handleRedirect();
  } catch (err) {
    showError(err.message);
  }
  if (store.get(STORE.refresh)) {
    show("player");
    showStatus("Lade …");
    tick();
  } else {
    show("login");
  }
})();
