# Spotify Genre

Eine kleine Web-App, die anzeigt, welcher Song gerade auf Spotify läuft, und dazu die Genres des Künstlers. Nur HTML, CSS und JavaScript: kein Backend, kein Build-Tool. Läuft am PC und am Handy und lässt sich als App auf den Startbildschirm legen.

**Sicherheit:** Die Anmeldung läuft über „Authorization Code with PKCE“ komplett im Browser. Dafür braucht die App nur die **Client ID**, und die ist nicht geheim. Ein **Client Secret wird nicht gebraucht und darf nie in dieses öffentliche Repo**. Die Tokens landen nur im `localStorage` deines Browsers, nie im Code.

> **Hinweis:** Seit Februar 2026 brauchen Spotify-Apps im Development Mode einen App-Besitzer mit **Spotify Premium**. Andere Konten, die die App nutzen sollen, musst du im Dashboard unter „User Management“ eintragen.

## Einrichtung

### 1. Öffentliches Repo auf GitHub anlegen und Code pushen

Lege auf GitHub ein öffentliches Repository an (z. B. `spotify-genre`) und pushe diese Dateien hinein:

```bash
git init
git add .
git commit -m "Spotify Genre"
git branch -M main
git remote add origin https://github.com/DEIN-NAME/spotify-genre.git
git push -u origin main
```

### 2. GitHub Pages einschalten und Adresse notieren

Im Repo auf **Settings → Pages** gehen. Unter „Build and deployment“ als Source „Deploy from a branch“ wählen, dann den Branch `main` und den Ordner `/ (root)` auswählen und speichern. Nach ein bis zwei Minuten steht oben die Adresse, z. B.:

```
https://DEIN-NAME.github.io/spotify-genre/
```

Notier dir diese Adresse genau so, mit `https://` und dem `/` am Ende.

### 3. App im Spotify-Dashboard anlegen

1. Auf [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) einloggen und **Create app** wählen.
2. Name und Beschreibung frei wählen.
3. Bei **Redirect URIs** die Pages-Adresse aus Schritt 2 eintragen (exakt gleich, inklusive `/` am Ende) und auf **Add** klicken.
4. Bei „Which API/SDKs are you planning to use?“ **Web API** anhaken.
5. Speichern. In den Einstellungen der App findest du jetzt die **Client ID**. Das Client Secret brauchst du nicht, lass es dort, wo es ist.

### 4. Client ID und Redirect-URI in `config.js` eintragen

Öffne `config.js` und trage beide Werte ein:

```js
const CLIENT_ID = "deine-client-id";
const REDIRECT_URI = "https://DEIN-NAME.github.io/spotify-genre/";
```

Dann committen und pushen:

```bash
git add config.js
git commit -m "Spotify Client ID eintragen"
git push
```

GitHub Pages aktualisiert die Seite nach etwa einer Minute.

### 5. Seite öffnen, einloggen und aufs Handy legen

1. Die Pages-Adresse öffnen und auf **Mit Spotify anmelden** tippen, dann bei Spotify zustimmen.
2. Etwas auf Spotify abspielen. Die Seite zeigt Cover, Titel, Künstler und Genres und aktualisiert sich alle 5 Sekunden.
3. Am Handy:
   - **Android (Chrome):** Menü ⋮ → **Zum Startbildschirm hinzufügen** bzw. **App installieren**.
   - **iPhone (Safari):** Teilen-Symbol → **Zum Home-Bildschirm**.

   Öffne danach die App vom Startbildschirm und melde dich dort einmal an. Auf dem iPhone hat die Startbildschirm-App einen eigenen Speicher, getrennt von Safari.

## Was die App macht

- Fragt alle 5 Sekunden `GET /v1/me/player/currently-playing` ab, aber nur, solange der Tab sichtbar ist. Beim Zurückkehren wird sofort aktualisiert.
- Holt die Genres des ersten Künstlers einzeln über `GET /v1/artists/{id}` und merkt sie sich pro Künstler.
- Das Genre kommt zuerst aus der Apple-Music-Suche (Genre des Songs, ohne API-Key). Nur wenn Apple den Song nicht kennt oder nicht antwortet, fragt die App Spotify und danach [MusicBrainz](https://musicbrainz.org) für jeden Künstler des Songs (Spotify liefert Apps im Development Mode seit 2026 meist keine Genres). MusicBrainz bleibt außerdem nötig, um die ähnlichen Künstler zu finden. Unter den Genres steht, woher sie kommen.
- Antwortet eine Quelle gerade nicht, steht das unter den Genres, und die App versucht es nach 15 Sekunden von selbst erneut.
- Erneuert den Zugang automatisch mit dem Refresh-Token, du musst dich also nicht ständig neu anmelden.
- **Abmelden** löscht alle Tokens aus dem Browser.
- Zeigt Hinweise, wenn nichts läuft, ein Podcast läuft oder keine Genres hinterlegt sind. Bei zu vielen Anfragen wartet sie so lange, wie Spotify es verlangt.

## Fehlersuche

- **„INVALID_CLIENT: Invalid redirect URI“**: Die Redirect-URI in `config.js` und im Dashboard stimmen nicht exakt überein (oft fehlt das `/` am Ende).
- **Fehler 403 nach dem Login**: Das Spotify-Konto ist im Dashboard nicht unter „User Management“ eingetragen, oder der App-Besitzer hat kein Premium.
- **Änderungen erscheinen nicht**: Seite neu laden. GitHub Pages braucht nach dem Push etwa eine Minute.

## Tests (optional, nur für Entwickler)

`tests/app.test.js` prüft Login, Genres, Fehlerfälle und Polling gegen nachgebaute Antworten von Spotify, MusicBrainz und Apple. Dafür brauchst du Node.js und Playwright:

```bash
npm i -D playwright
npx playwright install chromium
node tests/app.test.js
```

## Dateien

| Datei | Inhalt |
|---|---|
| `index.html` | Seite |
| `style.css` | Dunkles, mobiles Design |
| `app.js` | Login (PKCE), Token-Erneuerung, Polling, Anzeige |
| `config.js` | Client ID und Redirect-URI (öffentlich, kein Secret) |
| `manifest.json`, `icons/` | PWA, damit die Seite als App auf den Startbildschirm kann |
