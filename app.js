"use strict";

const POLL_MS = 5000;
const API = "https://api.spotify.com/v1";
const MB = "https://musicbrainz.org/ws/2";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const AUTH_URL = "https://accounts.spotify.com/authorize";
const STORE = { access: "sg_access_token", refresh: "sg_refresh_token", expires: "sg_expires_at",
                verifier: "sg_pkce_verifier", state: "sg_pkce_state", genres: "sg_genre_cache_v2" };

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
}

function clearTokens() {
  for (const k of [STORE.access, STORE.refresh, STORE.expires, STORE.verifier, STORE.state]) store.del(k);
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

async function api(path, retried = false) {
  if (Number(store.get(STORE.expires)) - Date.now() < 60_000) await refreshToken();
  const res = await fetch(API + path, { headers: { Authorization: `Bearer ${store.get(STORE.access)}` } });

  if (res.status === 401 && !retried) { await refreshToken(); return api(path, true); }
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

// Genres pro Artist-ID, auch über Neuladen hinweg (sie ändern sich selten).
// Eintrag: { genres: [...], source: "Spotify" | "MusicBrainz" | null }
store.del("sg_genre_cache"); // alter Cache aus v1 enthielt nur leere Listen
const genreCache = (() => {
  try { return JSON.parse(store.get(STORE.genres)) || {}; } catch { return {}; }
})();

// MusicBrainz erlaubt höchstens 1 Anfrage pro Sekunde.
let mbNext = 0;
async function mb(path) {
  const wait = mbNext - Date.now();
  mbNext = Math.max(Date.now(), mbNext) + 1100;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const res = await fetch(`${MB}${path}${path.includes("?") ? "&" : "?"}fmt=json`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`MusicBrainz-Fehler ${res.status}`);
  return res.json();
}

const norm = (s) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

async function musicBrainzGenres(artist) {
  // 1. Genau über den Spotify-Link, den MusicBrainz beim Künstler hinterlegt hat.
  const link = await mb(`/url?resource=${encodeURIComponent(`https://open.spotify.com/artist/${artist.id}`)}&inc=artist-rels`);
  let mbid = link?.relations?.find((r) => r.artist)?.artist.id;
  // 2. Sonst per Name, aber nur bei exakt gleichem Namen, damit kein falscher Künstler erscheint.
  if (!mbid && artist.name) {
    const found = await mb(`/artist?query=${encodeURIComponent(`artist:"${artist.name.replace(/"/g, "")}"`)}&limit=5`);
    mbid = found?.artists?.find((a) => a.score >= 90 && norm(a.name) === norm(artist.name))?.id;
  }
  if (!mbid) return [];
  const info = await mb(`/artist/${mbid}?inc=genres`);
  return (info?.genres || [])
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)
    .map((g) => g.name);
}

async function getGenres(artist) {
  if (!genreCache[artist.id]) {
    // Nur Einzelabfrage: "Get Several Artists" gibt es seit Feb. 2026 nicht mehr.
    const data = await api(`/artists/${encodeURIComponent(artist.id)}`);
    // Seit 2026 liefert Spotify Apps im Development Mode meist keine Genres mehr.
    let entry = { genres: data?.genres || [], source: "Spotify" };
    if (!entry.genres.length) {
      try {
        entry = { genres: await musicBrainzGenres(artist), source: "MusicBrainz" };
      } catch {
        return { genres: [], source: null }; // MusicBrainz nicht erreichbar: nicht cachen, später neu versuchen
      }
    }
    genreCache[artist.id] = entry;
    store.set(STORE.genres, JSON.stringify(genreCache));
  }
  return genreCache[artist.id];
}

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
}

function renderGenres({ genres, source }) {
  const list = $("genres");
  list.replaceChildren();
  $("genre-source").textContent = genres.length && source ? `Genres laut ${source}` : "";
  if (!genres.length) {
    const li = document.createElement("li");
    li.textContent = "Keine Genres hinterlegt";
    list.append(li);
    return;
  }
  for (const g of genres) {
    const li = document.createElement("li");
    li.className = "tag";
    li.textContent = g;
    list.append(li);
  }
}

let lastKey = null; // verhindert unnötiges Neuzeichnen und Flackern

// Fortschritt: Spotify liefert ihn nur alle 5 s, dazwischen rechnen wir lokal weiter.
let progress = null;

function formatTime(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function renderProgress() {
  $("progress").hidden = !progress;
  if (!progress) return;
  const { base, at, duration, playing } = progress;
  const elapsed = Math.min(duration, base + (playing ? Date.now() - at : 0));
  $("bar-fill").style.width = `${(elapsed / duration) * 100}%`;
  $("elapsed").textContent = formatTime(elapsed);
  $("remaining").textContent = `-${formatTime(duration - elapsed)}`;
}
setInterval(() => { if (!document.hidden) renderProgress(); }, 1000);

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

  const key = `${item.id || item.uri}|${data.is_playing}`;
  if (key === lastKey) return;

  const artist = item.artists?.[0];
  $("title").textContent = item.name || "Unbekannter Titel";
  $("artist").textContent = (item.artists || []).map((a) => a.name).join(", ") || "Unbekannter Künstler";
  $("paused").hidden = data.is_playing !== false;
  const img = item.album?.images?.[0]?.url;
  if (img) $("cover").src = img; else $("cover").removeAttribute("src");
  $("cover").alt = item.album?.name ? `Cover von ${item.album.name}` : "";
  setLink("open-track", item.external_urls?.spotify);
  setLink("open-artist", artist?.external_urls?.spotify);

  $("status").textContent = "";
  $("track").hidden = false;
  lastKey = key;

  // Lokale Dateien haben keine Artist-ID.
  if (!artist?.id) return renderGenres({ genres: [] });
  if (!genreCache[artist.id]) {
    $("genres").replaceChildren(Object.assign(document.createElement("li"), { textContent: "Suche Genres …" }));
    $("genre-source").textContent = "";
  }
  try {
    const result = await getGenres(artist);
    if (lastKey === key) renderGenres(result);
  } catch (err) {
    lastKey = null; // beim nächsten Durchlauf neu versuchen
    throw err;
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
  showStatus("");
  show("login");
}

// ---------- Start ----------

$("login").addEventListener("click", () => login().catch((e) => showError(e.message)));
$("logout").addEventListener("click", () => { logout(); showError(""); });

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
