# Timelapse

Minimal, desktop-only screen timelapse recorder powered by **FFmpeg WASM**. Everything runs locally in your browser — nothing is uploaded.

**Live site:** https://v3nk47xd.github.io/timelapse/

## Features

- **Live encoding:** Encodes frames **during recording** so MP4 finalizes almost instantly on Stop
  - **WebCodecs (`VideoEncoder`) + `mp4-muxer`** for hardware-accelerated H.264 MP4
  - **WebGPU scaling** when available for GPU-accelerated frame resizing (zero-copy when dimensions match, Canvas 2D fallback otherwise)
  - **FFmpeg WASM live chunked fallback** for browsers without WebCodecs H.264 (encodes rolling batches during recording and stream-copy concatenates on Stop)
- **Speed slider:** `1x`, `2x`, `5x`, `10x`, `20x`, `50x`, `100x`, `200x`, `500x` using a background Web Worker timer
- **CPU & Quality slider:** `Fast` (Low CPU / 720p / 2.5 Mbps), `Medium` (Balanced / 1080p / 5 Mbps), `Slow` (High CPU / 1440p / 10 Mbps)
- **Offline ready:** Full site and FFmpeg WASM core are cached locally after first load, and checked for updates automatically when online
- **Live preview toggle**, Pause / Resume (`Space`), instant MP4 download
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
