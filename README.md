# Spyglass

A Chrome extension that shows what your browser is actually receiving and playing for any HTML5 video.

Forked from the <a href="https://chromewebstore.google.com/detail/njbhmgldamdojpimengllfipaipcinfk" target="_blank" rel="noopener noreferrer">Mirqab</a>  extension.

## Features
- Real resolution, frame rate, dropped frames, buffer and live latency
- Codec, HDR, available qualities, audio, captions and DRM
- Throughput, CDN, stream URLs and playlist health
- Alerts for stalls, dropped frames and frozen live streams
- Copy stats, export JSON or CSV, screenshot, yt-dlp command with the video title
- Follow-system, 12 light and 12 dark themes, and your own font
- No telemetry

## Screenshots

| Side panel (Dark) | Side Panel (white) |
|---|---|
| ![Side panel (Dark)](docs/screenshots/sidepanel.png) | ![Side Panel (White)](docs/screenshots/sidepanel_white.png) |

| Overlay | Settings 
|---|---|
| ![Overlay](docs/screenshots/overlay.png) | ![Settings](docs/screenshots/settings.png) |

| Actions |
|---|
| ![Actions](docs/screenshots/actions.png) | 


## Shortcuts
- `Alt+Shift+S`: open Spyglass
- `Alt+Shift+M`: show or hide the overlay

## Install
1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the folder containing `manifest.json`.
3. Reload tabs that were already open.

Needs Chrome 114 or newer.

See [USAGE.md](USAGE.md) for how to use it and [CREDITS.md](CREDITS.md) for credits.
