/**
 * Isolated-world half of the page bridge.
 *
 * Receives the read-only facts gathered by content/page-hook.js (MSE codecs,
 * EME key systems, parsed manifests, SourceBuffer append sizes, Resource
 * Timing entries) and keeps them in a single mutable state object the rest of
 * the content script reads from.
 */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  if (VPI.bridge) return;

  const CHANNEL = '__VPI__';

  const state = {
    ready: false,
    mse: { supported: typeof MediaSource !== 'undefined', used: false, instances: 0, sourceBuffers: [] },
    drm: { encrypted: false, keySystem: null, requested: [], fromManifest: [] },
    stream: { hlsMaster: null, hlsMedia: null, dash: null, activeVariantUrl: null },
    // What the player says about itself, when it emits CMCD.
    cmcd: null,
    // One record per manifest refresh, oldest first.
    manifestRefreshes: [],
    licenseRequests: [],
    appends: [],
    requests: [],
    players: [],
    firstMediaRequestAt: null,
    navigationStart: performance.timeOrigin,
  };

  const MAX_REQUESTS = 200;

  function send(type, payload) {
    try {
      window.postMessage({ [CHANNEL]: 'cs->page', type, payload }, '*');
    } catch {
      /* ignore */
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data[CHANNEL] !== 'page->cs') return;

    switch (data.type) {
      case 'ready':
        send('hello');
        break;
      case 'snapshot': {
        const s = data.payload || {};
        state.ready = true;
        if (s.mse) state.mse = s.mse;
        if (s.drm) state.drm = { ...state.drm, ...s.drm };
        if (s.stream) state.stream = s.stream;
        if (s.cmcd) state.cmcd = s.cmcd;
        if (Array.isArray(s.manifestRefreshes)) mergeRefreshes(s.manifestRefreshes);
        if (Array.isArray(s.licenseRequests)) state.licenseRequests = s.licenseRequests;
        if (Array.isArray(s.appends)) state.appends = s.appends;
        if (Array.isArray(s.requests)) mergeRequests(s.requests);
        if (Array.isArray(s.players)) state.players = s.players;
        if (typeof s.firstMediaRequestAt === 'number') state.firstMediaRequestAt = s.firstMediaRequestAt;
        if (typeof s.navigationStart === 'number') state.navigationStart = s.navigationStart;
        break;
      }
      case 'mse':
        state.mse = data.payload || state.mse;
        break;
      case 'drm':
        state.drm = { ...state.drm, ...(data.payload || {}) };
        break;
      case 'stream':
        state.stream = data.payload || state.stream;
        break;
      case 'cmcd':
        state.cmcd = data.payload || state.cmcd;
        break;
      case 'license':
        if (Array.isArray(data.payload)) state.licenseRequests = data.payload;
        break;
      case 'appends':
        if (Array.isArray(data.payload)) state.appends = data.payload;
        break;
      case 'requests':
        if (Array.isArray(data.payload)) mergeRequests(data.payload);
        break;
      case 'players':
        if (Array.isArray(data.payload)) state.players = data.payload;
        break;
      default:
        break;
    }
  });

  const MAX_REFRESHES = 60;

  /**
   * Refreshes accumulate on this side too, because the hook only sends its most
   * recent window. Deduplicated on (url, at): a resync re-sends records we have.
   */
  function mergeRefreshes(incoming) {
    const seen = new Set(state.manifestRefreshes.map((r) => `${r.url}@${r.at}`));
    for (const record of incoming) {
      if (!record || !record.url) continue;
      const key = `${record.url}@${record.at}`;
      if (seen.has(key)) continue;
      seen.add(key);
      state.manifestRefreshes.push(record);
    }
    state.manifestRefreshes.sort((a, b) => a.at - b.at);
    if (state.manifestRefreshes.length > MAX_REFRESHES) {
      state.manifestRefreshes.splice(0, state.manifestRefreshes.length - MAX_REFRESHES);
    }
  }

  /** Requests are keyed by URL so Resource Timing and webRequest data merge. */
  function mergeRequests(incoming) {
    for (const entry of incoming) {
      if (!entry || !entry.url) continue;
      const existing = state.requests.find((r) => r.url === entry.url && Math.abs((r.startMs || 0) - (entry.startMs || 0)) < 1500);
      if (existing) {
        if (!existing.bytes && entry.bytes) existing.bytes = entry.bytes;
        if (!existing.durationMs && entry.durationMs) existing.durationMs = entry.durationMs;
        if (existing.ttfbMs == null && entry.ttfbMs != null) existing.ttfbMs = entry.ttfbMs;
      } else {
        state.requests.push(entry);
      }
    }
    state.requests.sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
    if (state.requests.length > MAX_REQUESTS) state.requests.splice(0, state.requests.length - MAX_REQUESTS);
  }

  /** Called by the video monitor when a media element fires `encrypted`. */
  function reportEncrypted(initDataType) {
    state.drm.encrypted = true;
    send('encrypted', { initDataType: initDataType || null });
  }

  // The MAIN-world hook may have installed its listener before or after this
  // file ran, so keep saying hello until it answers with a snapshot.
  let attempts = 0;
  send('hello');
  const helloTimer = setInterval(() => {
    attempts += 1;
    if (state.ready || attempts > 40) {
      clearInterval(helloTimer);
      return;
    }
    send('hello');
  }, 250);

  VPI.bridge = {
    state,
    reportEncrypted,
    /** Ask the page hook for a fresh full snapshot (used by "Refresh Detection"). */
    resync: () => send('resync'),
  };
})();
