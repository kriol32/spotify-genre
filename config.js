// Öffentliche Einstellungen. Hier gehört KEIN Client Secret hinein:
// Beim PKCE-Login braucht die App nur die Client ID, und die ist nicht geheim.
const CLIENT_ID = "ca9c8f470b6f41209aab02b76c8fff46";

// Muss exakt so im Spotify-Dashboard als Redirect-URI eingetragen sein (inkl. "/" am Ende).
const REDIRECT_URI = "https://kriol32.github.io/spotify-genre/";

// user-modify-playback-state: für Pause/Weiter/Zurück (nur mit Spotify Premium)
const SCOPES = "user-read-currently-playing user-modify-playback-state";
