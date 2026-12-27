/**
 * Value formatting helpers, shared by the content script, overlay and popup.
 *
 * Runs as a classic script in the extension's isolated world, so everything is
 * hung off a single `VPI` namespace on globalThis rather than exported.
 */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  if (VPI.fmt) return;

  const UNAVAILABLE = 'Unavailable';

  /** True for values we should render as "Unavailable" rather than guess at. */
  const missing = (v) => v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v));

  const int = (n) => (missing(n) ? UNAVAILABLE : Math.round(n).toLocaleString('en-US'));

  const fixed = (n, digits = 2) => (missing(n) ? UNAVAILABLE : n.toFixed(digits));

  /** Seconds -> HH:MM:SS (or MM:SS below an hour). Negative clamps to 0. */
  const clock = (seconds) => {
    if (missing(seconds)) return UNAVAILABLE;
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  };

  /** Wall-clock time of day, for event log rows. */
  const timeOfDay = (ms) => {
    const d = new Date(ms);
    const pad = (x) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };

  const secs = (seconds, digits = 1) =>
    missing(seconds) ? UNAVAILABLE : `${seconds.toFixed(digits)} sec`;

  const ms = (milliseconds) => {
    if (missing(milliseconds)) return UNAVAILABLE;
    return milliseconds >= 1000 ? `${(milliseconds / 1000).toFixed(2)} sec` : `${Math.round(milliseconds)} ms`;
  };

  const bytes = (b) => {
    if (missing(b) || b <= 0) return UNAVAILABLE;
    const units = ['B', 'KB', 'MB', 'GB'];
    let v = b;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v.toFixed(v < 10 && i > 0 ? 2 : i === 0 ? 0 : 1)} ${units[i]}`;
  };

  /** Bits per second -> human bitrate. `approx` prefixes with ~ per PRD §25. */
  const bitrate = (bps, approx = false) => {
    if (missing(bps) || bps <= 0) return UNAVAILABLE;
    const tilde = approx ? '~' : '';
    if (bps >= 1e9) return `${tilde}${(bps / 1e9).toFixed(2)} Gbps`;
    if (bps >= 1e6) return `${tilde}${(bps / 1e6).toFixed(bps >= 1e7 ? 1 : 2)} Mbps`;
    if (bps >= 1e3) return `${tilde}${Math.round(bps / 1e3)} kbps`;
    return `${tilde}${Math.round(bps)} bps`;
  };

  const percent = (fraction, digits = 3) =>
    missing(fraction) ? UNAVAILABLE : `${(fraction * 100).toFixed(digits)}%`;

  const dims = (w, h) => (!w || !h ? UNAVAILABLE : `${Math.round(w)} × ${Math.round(h)}`);

  const yesNo = (v) => (v === null || v === undefined ? UNAVAILABLE : v ? 'Yes' : 'No');

  /** Shorten a URL for single-line display, keeping the filename visible. */
  const shortUrl = (url, max = 52) => {
    if (!url) return UNAVAILABLE;
    let path = url;
    try {
      const u = new URL(url);
      path = u.pathname.split('/').pop() || u.pathname;
      if (u.search) path += '?…';
    } catch {
      /* not a parseable URL — fall through to raw truncation */
    }
    return path.length > max ? `…${path.slice(-(max - 1))}` : path;
  };

  const hostOf = (url) => {
    try {
      return new URL(url).hostname;
    } catch {
      return null;
    }
  };

  VPI.fmt = {
    UNAVAILABLE,
    missing,
    int,
    fixed,
    clock,
    timeOfDay,
    secs,
    ms,
    bytes,
    bitrate,
    percent,
    dims,
    yesNo,
    shortUrl,
    hostOf,
  };
})();
