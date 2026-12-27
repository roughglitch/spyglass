# How to use Spyglass

## Start
1. Open a page with a video and press play.
2. Click the Spyglass toolbar icon (or press `Alt+Shift+S`) to open the side panel.
3. If there are several videos, click the page title and choose one.

## Views
- **Side panel:** all readings in four tabs: Overview, Media, Network and Logs.
- **Overlay:** click **Show overlay** or press `Alt+Shift+M`. Drag its header to move it. It can't appear over a fullscreen `<video>` element.
- **Popup:** turn off **Toolbar icon opens side panel** in Settings.

## Actions
The **Actions** button collapses or expands these.

| Button | What it does |
|---|---|
| Copy URL | Copies the best stream URL |
| Copy stats | Copies the readings as text |
| yt-dlp info | Copies title, description, page URL and command |
| yt-dlp command | Copies only the command |
| Screenshot | Copy the frame or download it as PNG |
| Export | Saves session JSON or a timeline CSV |

## Download with yt-dlp
1. Install [yt-dlp](https://github.com/yt-dlp/yt-dlp).
2. Click **yt-dlp command** and paste it into a terminal.

**yt-dlp info** copies the same with the title, description and URL.

DRM-protected video can't be downloaded this way.

## Settings
Theme, font, refresh rate, compact overlay, automatic overlay, alerts and toolbar behaviour. To use your own font, click **Upload font** in the side panel (`.ttf`, `.otf`, `.woff`, `.woff2`, under 3 MB).

## Problems
- **Reload this tab:** refresh the page.
- **Unavailable:** the browser or site doesn't provide that reading.
- **Screenshot fails:** the video is protected or the site blocks capture.
- **Shared URLs:** they may contain access tokens, so share with care.
