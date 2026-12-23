# Timelapse

Minimal, desktop-only screen timelapse recorder powered by **FFmpeg WASM**. Everything runs locally in your browser — nothing is uploaded.

**Live site:** https://v3nk47xd.github.io/timelapse/

## Features

- **Speed slider:** `1x`, `2x`, `5x`, `10x`, `20x`, `50x`, `100x`, `200x`, `500x`
  - `1x–5x` capture via `MediaRecorder` and speed up with `setpts`
  - `10x–500x` capture worker-timed JPEG snapshots for minimal CPU & RAM
- **CPU / Encoding slider:** `Fast` (Low CPU / 720p), `Medium` (Balanced / 1080p), `Slow` (High CPU / 1440p)
- **Offline ready:** Full site and FFmpeg WASM core are cached locally after first load, and checked for updates automatically when online
- **Live preview toggle**, Pause / Resume (`Space`), instant MP4 download, and one-click preset re-encode
- **PC-only:** Mobile browsers see a clean prompt asking them to open the site on a PC

## Development

```bash
npm install
npm run dev
```

## Build & Deploy

```bash
npm run build
```

Commit the updated `dist/` folder and push to `main`. GitHub Actions deploys the prebuilt `dist/` folder directly to GitHub Pages (no CI build step).
