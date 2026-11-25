# NovaPlayer-TMA-Web (v1)

Standalone Telegram Mini App web implementation of **NovaPlayer** using vanilla HTML, CSS, and JavaScript.

## Included Features (v1)
- NovaPlayer dark theme (`#121212` background, `#1E1E1E` surface, `#29B6F6` accent blue)
- Official Telegram Mini App SDK integration (`telegram-web-app.js`: `ready()`, `expand()`, theme sync, `BackButton`, viewport height sync) with safe browser fallback
- User-initiated video file picker (`<input type="file" accept="video/*" multiple>`)
- Inline HTML5 `<video>` playback with play/pause, `-10s` / `+10s` seeking, double-tap seek, timeline scrubber, aspect-ratio cycling, controls lock, and fullscreen toggle
- Playback timer badge (`Count: N` & `MM:SS (+10m)`) and 10-minute (`600,000 ms`) unlocked playback countdown persisted in `localStorage`
- `"Playback Time Expired"` modal that pauses video when remaining unlocked time hits `00:00` while preserving playback position

## How to Run & Preview Locally

From inside `NovaPlayer-TMA-Web`:

```bash
cd NovaPlayer-TMA-Web
python3 -m http.server 4173
```

Or using Node/npx:

```bash
cd NovaPlayer-TMA-Web
npx serve -l 4173 .
```

Then open `http://localhost:4173` in a browser (use mobile device emulation or your phone on the same network) to test choosing local video files, playback, and the 10-minute timer UI.

## Previewing Inside Telegram

Telegram Mini Apps require an **HTTPS** URL to launch inside Telegram:
1. Deploy `NovaPlayer-TMA-Web` to a static HTTPS host (or expose port `4173` temporarily with an HTTPS tunnel).
2. Configure the HTTPS URL as your Mini App URL in `@BotFather`.
3. Open and test the Mini App inside Telegram on Android/iOS before treating it as ready for Telegram release.
