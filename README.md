# Audiobook Client

An iPhone-friendly web app for [Audiobookshelf](https://www.audiobookshelf.org/). Add it to your Home Screen and it behaves like an app: lock-screen controls, offline downloads, and progress that syncs with your server.

**Open it:** https://tacobears.github.io/audiobook-client/ then in Safari tap **Share → Add to Home Screen**.

## Server setup (once, by the server admin)

Audiobookshelf blocks requests from other websites by default. In the web client go to
**Settings → CORS allowed origins** and add:

```
https://tacobears.github.io
```

Then sign in with your server address (e.g. `https://abs.example.com/audiobookshelf`) and your username and password. You can also paste the URL of any page from the web client; a library URL makes that library the default.

## Features

- Streams straight from the server, with no socket connection. Pausing for hours and pressing play just works: the app refreshes its login and reopens the file at the same spot.
- Lock screen and Control Center controls, AirPods play/pause, skip back/forward.
- Playback speed (0.5×–3×), sleep timer (minutes or end of chapter), chapter list and next/previous chapter, configurable skip intervals, rewind 5 s after long pauses.
- Progress saves on the phone every few seconds and syncs to the server as listening sessions, so it shows up in the web client's stats. Offline listening is queued and sent when you reconnect.
- Listening log: today / last 7 days, every session with time listened and position. Each book's page links to its own log.
- Per-book downloads for offline listening, resumable if interrupted. Remove them from the book page or Settings.
- Library tab: switch libraries at the top, and browse by Books, Series, Collections or Playlists. Sort books by title, author, recently added or recently played. Playlists and collections are the server's own, so they show up in the web client too. Play a series or playlist and the next book starts when one finishes.
- “Add to…” on any book adds it to playlists (private) or collections (shared, if your account can edit).
- Wish list: search Audible (through your server) for books you don't own yet, or tap “Want to read” on a book you have. Add notes, and see when a wished-for book shows up in one of your libraries. The list is saved in a private, empty playlist called “Wish list (Audiobook Client)” so it syncs across devices. Please don't delete that playlist.
- Goodreads: every book and wish-list entry links to Goodreads: straight to the book's page when [Open Library](https://openlibrary.org) knows the book (the title and author are sent there to look it up), otherwise to a search with audiobook extras like “(Unabridged)” removed. In Settings you can import your Goodreads export (want-to-read goes to the wish list, read books you own get marked finished) and export finished books and the wish list as a file Goodreads can import. Goodreads has had no public API since 2020, so there's no automatic sync.
- Skip intervals can be changed right from the player: tap **Skip**, or press and hold a skip button.

## Limits (iOS web apps)

- iOS has a bug where a home-screen web app can't be resumed from the lock screen once it's been paused there for more than about 5 seconds ([WebKit bug 243258](https://bugs.webkit.org/show_bug.cgi?id=243258)). As a workaround, a pause from the lock screen mutes the book and keeps it running quietly in the background. Play then picks up exactly where you paused. After 15 minutes it becomes a real pause, and you'll need to open the app to resume. You can change the 15 minutes or turn this off in Settings.

- iOS can clear a web app's storage if it isn't used for a few weeks. Adding the app to the Home Screen makes that much less likely. Downloads are easy to redo.
- Audio files are played as-is (no server transcoding). MP3, M4B/M4A and AAC all play on iPhone.
- The web client doesn't update live while you listen here; it catches up on refresh.

## How it works

Plain HTML, CSS and JavaScript modules, no build step. GitHub Pages serves the repo as-is.

| File | What it does |
| --- | --- |
| `js/api.js` | Login, token refresh, API calls (token sent as `?token=` so CORS stays simple) |
| `js/player.js` | Audio engine: multi-file books, chapters, speed, sleep timer, Media Session, error recovery |
| `js/sync.js` | Local progress and listening sessions, synced with `POST /api/session/local-all` |
| `js/downloads.js` | Offline downloads stored in IndexedDB in 4 MB pieces |
| `js/shelves.js` | Libraries, series, collections, playlists and the wish list |
| `js/db.js` | IndexedDB wrapper |
| `sw.js` | Offline app shell and cover cache |

## License

MIT. See [LICENSE](LICENSE).
