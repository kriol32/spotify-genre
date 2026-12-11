"use strict";

const POLL_MS = 5000;
const API = "https://api.spotify.com/v1";
const TOKEN_URL = "https://accounts.spotify.com/api/token";
const AUTH_URL = "https://accounts.spotify.com/authorize";
const STORE = { access: "sg_access_token", refresh: "sg_refresh_token", expires: "sg_expires_at",
                verifier: "sg_pkce_verifier", state: "sg_pkce_state", genres: "sg_genre_cache" };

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

// Genres pro Artist-ID, auch über Neuladen hinweg (sie ändern sich selten).
const genreCache = (() => {
  try { return JSON.parse(store.get(STORE.genres)) || {}; } catch { return {}; }
})();

async function getGenres(artistId) {
  if (!genreCache[artistId]) {
    // Nur Einzelabfrage: "Get Several Artists" gibt es seit Feb. 2026 nicht mehr.
    const artist = await api(`/artists/${encodeURIComponent(artistId)}`);
    genreCache[artistId] = artist?.genres || [];
    store.set(STORE.genres, JSON.stringify(genreCache));
  }
  return genreCache[artistId];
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
  $("status").textContent = msg;
  lastKey = null;
}

function renderGenres(genres) {
  const list = $("genres");
  list.replaceChildren();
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

  const key = `${item.id || item.uri}|${data.is_playing}`;
  if (key === lastKey) return;

  const artist = item.artists?.[0];
  $("title").textContent = item.name || "Unbekannter Titel";
  $("artist").textContent = (item.artists || []).map((a) => a.name).join(", ") || "Unbekannter Künstler";
  $("paused").hidden = data.is_playing !== false;
  const img = item.album?.images?.[0]?.url;
  if (img) $("cover").src = img; else $("cover").removeAttribute("src");
  $("cover").alt = item.album?.name ? `Cover von ${item.album.name}` : "";

  // Lokale Dateien haben keine Artist-ID.
  renderGenres(artist?.id ? await getGenres(artist.id) : []);
  $("status").textContent = "";
  $("track").hidden = false;
  lastKey = key;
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
