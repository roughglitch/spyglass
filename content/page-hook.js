/**
 * Page-world hook (MAIN world, document_start).
 *
 * Content scripts run in an isolated world and therefore cannot see the page's
 * MediaSource/SourceBuffer objects, its EME key-system requests, or the bodies
 * of manifests the player fetches. This script runs in the page's own context
 * and observes those, forwarding read-only facts to the isolated world over
 * window.postMessage.
 *
 * Rules this file follows strictly:
 *   - every hook calls through to the original implementation, unconditionally;
 *   - no request is blocked, delayed, retried or modified;
 *   - response bodies are only read for manifests (small text), via clone();
 *   - every hook body is wrapped so a failure can never break the page.
 */
(() => {
  if (window.__VPI_PAGE_HOOK__) return;
  window.__VPI_PAGE_HOOK__ = true;

  const CHANNEL = '__VPI__';
  const MAX_LADDER = 60;
  const MAX_APPENDS = 40;
  const MAX_REQUESTS = 150;
  const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
  const MAX_CMCD_SAMPLES = 60;
  // Enough refreshes to judge cadence and staleness over a couple of minutes at
  // any realistic target duration.
  const MAX_REFRESHES = 60;
  const MAX_LICENSE_REQUESTS = 10;

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  const state = {
    mse: {
      supported: typeof window.MediaSource !== 'undefined',
      used: false,
      instances: 0,
      sourceBuffers: [], // { id, msId, mimeType, kind } — every buffer, any player
      byInstance: {},    // msId -> [{ id, mimeType, kind }]
      blobUrls: {},      // blob: URL -> msId, so a video element maps to its own codecs
    },
    drm: {
      encrypted: false,        // set from the isolated world's `encrypted` events
      keySystem: null,         // e.g. com.widevine.alpha
      requested: [],           // every key system the page asked for
      videoRobustness: null,
      audioRobustness: null,
      sessionTypes: null,
      fromManifest: [],        // key systems named in the manifest
    },
    stream: {
      hlsMaster: null,         // { url, variants: [], audioRenditions: [] }
      hlsMedia: null,          // { url, segmentDuration, live, partTarget, keyMethod }
      dash: null,              // { url, live, representations: [], segmentDuration }
      activeVariantUrl: null,
    },
    // What the player says about itself, if it emits CMCD (CTA-5004). Everything
    // else in this extension is our own measurement; this is the player's.
    cmcd: {
      seen: false,
      modes: [],               // 'query' and/or 'header'
      session: {},             // sid, cid, sf, st, v — stable for the session
      latest: {},              // the most recent value seen for every key
      updatedAt: null,
      samples: [],             // { at, bl, mtp, br, ot } for comparison over time
      starvations: 0,          // requests flagged bs (buffer starvation)
      startups: 0,             // requests flagged su (startup)
    },
    // One record per manifest refresh, so the playlist can be watched over time
    // rather than only in its latest state.
    manifestRefreshes: [],     // { url, kind, at, mediaSequence, ... }
    licenseRequests: [],       // { url, at, durationMs, status }
    appends: [],               // { bytes, seconds, at, kind }
    requests: [],              // { url, kind, startMs, durationMs, bytes, source }
    players: [],
    firstMediaRequestAt: null,
    navigationStart: performance.timeOrigin,
  };

  let pendingRequests = [];
  let flushTimer = null;

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------

  function post(type, payload) {
    try {
      window.postMessage({ [CHANNEL]: 'page->cs', type, payload }, '*');
    } catch {
      /* structured-clone failures must never propagate into page code */
    }
  }

  function snapshot() {
    return {
      mse: state.mse,
      drm: state.drm,
      stream: state.stream,
      cmcd: state.cmcd,
      manifestRefreshes: state.manifestRefreshes.slice(-MAX_REFRESHES),
      licenseRequests: state.licenseRequests.slice(-MAX_LICENSE_REQUESTS),
      appends: state.appends.slice(-MAX_APPENDS),
      requests: state.requests.slice(-MAX_REQUESTS),
      players: detectPlayers(),
      firstMediaRequestAt: state.firstMediaRequestAt,
      navigationStart: state.navigationStart,
    };
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data[CHANNEL] !== 'cs->page') return;
    if (data.type === 'hello' || data.type === 'resync') post('snapshot', snapshot());
    if (data.type === 'encrypted') {
      // The isolated world sees the `encrypted` event; it lives with the rest of
      // the DRM facts here so the snapshot stays the single source of truth.
      state.drm.encrypted = true;
      if (!state.drm.keySystem && data.payload && data.payload.initDataType) {
        state.drm.initDataType = data.payload.initDataType;
      }
      post('drm', state.drm);
    }
  });

  function queueRequest(entry) {
    state.requests.push(entry);
    if (state.requests.length > MAX_REQUESTS) state.requests.splice(0, state.requests.length - MAX_REQUESTS);
    if (state.firstMediaRequestAt === null) state.firstMediaRequestAt = entry.startMs;
    pendingRequests.push(entry);
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        const batch = pendingRequests;
        pendingRequests = [];
        post('requests', batch);
      }, 400);
    }
  }

  // ---------------------------------------------------------------------------
  // URL classification (kept deliberately simple; the isolated world does the
  // authoritative classification with utils/metrics.js)
  // ---------------------------------------------------------------------------

  function quickKind(url, contentType) {
    if (!url) return null;
    const u = String(url);
    if (contentType) {
      if (/application\/(vnd\.apple\.mpegurl|x-mpegurl)/i.test(contentType)) return 'hls-manifest';
      if (/application\/dash\+xml/i.test(contentType)) return 'dash-manifest';
    }
    if (/\.m3u8(\?|$|#)/i.test(u)) return 'hls-manifest';
    if (/\.mpd(\?|$|#)/i.test(u)) return 'dash-manifest';
    if (/\.(m4s|ts|cmfv|cmfa|cmft)(\?|$|#)/i.test(u)) return 'segment';
    if (/\.(mp4|m4v|m4a|webm|weba|aac|mp3)(\?|$|#)/i.test(u)) return 'media-file';
    if (/\/(seg|segment|chunk|frag|fragment)[-_0-9]/i.test(u)) return 'segment';
    if (/\.isml?\/(manifest|quality)/i.test(u)) return 'smooth-manifest';
    return null;
  }

  const absolute = (url, base) => {
    try {
      return new URL(url, base || location.href).href;
    } catch {
      return url;
    }
  };

  // ---------------------------------------------------------------------------
  // MediaSource / SourceBuffer — codec strings and true segment bitrate
  // ---------------------------------------------------------------------------

  function hookMediaSource() {
    const MS = window.MediaSource;
    if (!MS || !MS.prototype) return;

    let sbId = 0;
    let msId = 0;
    // Identity map from MediaSource instance to the record of its buffers, so
    // codecs can be attributed to the right player on a multi-player page.
    const msRecords = new WeakMap();

    const recordFor = (mediaSource) => {
      let record = msRecords.get(mediaSource);
      if (!record) {
        msId += 1;
        record = { msId, buffers: [] };
        msRecords.set(mediaSource, record);
        state.mse.byInstance[msId] = record.buffers;
        state.mse.instances = Math.max(state.mse.instances, msId);
      }
      return record;
    };
    const kindOf = (mime) => {
      const m = String(mime || '').toLowerCase();
      const hasVideo = /avc|hev|hvc|av01|vp0?[89]|vvc|dvh|dva|mp4v/.test(m);
      const hasAudio = /mp4a|opus|vorbis|ac-3|ec-3|ac-4|flac|mp3/.test(m);
      if (m.startsWith('audio/')) return 'audio';
      if (hasVideo && hasAudio) return 'muxed';
      if (hasVideo) return 'video';
      if (hasAudio) return 'audio';
      return 'unknown';
    };

    const origAddSourceBuffer = MS.prototype.addSourceBuffer;
    MS.prototype.addSourceBuffer = function addSourceBuffer(mimeType) {
      const sb = origAddSourceBuffer.apply(this, arguments);
      try {
        state.mse.used = true;
        const owner = recordFor(this);
        const record = { id: (sbId += 1), msId: owner.msId, mimeType: String(mimeType), kind: kindOf(mimeType) };
        owner.buffers.push(record);
        state.mse.sourceBuffers.push(record);
        instrumentSourceBuffer(sb, record);
        post('mse', state.mse);
      } catch {
        /* observation only */
      }
      return sb;
    };

    // Associate the blob: URL a player assigns to its <video> with the
    // MediaSource behind it. Without this, codecs could only be reported for
    // pages that have exactly one player.
    const origCreateObjectURL = URL.createObjectURL;
    if (typeof origCreateObjectURL === 'function') {
      URL.createObjectURL = function createObjectURL(object) {
        const url = origCreateObjectURL.apply(this, arguments);
        try {
          if (object && typeof MediaSource !== 'undefined' && object instanceof MS) {
            state.mse.used = true;
            state.mse.blobUrls[url] = recordFor(object).msId;
            post('mse', state.mse);
          }
        } catch {
          /* ignore */
        }
        return url;
      };

      const origRevokeObjectURL = URL.revokeObjectURL;
      if (typeof origRevokeObjectURL === 'function') {
        URL.revokeObjectURL = function revokeObjectURL(url) {
          try {
            delete state.mse.blobUrls[url];
          } catch {
            /* ignore */
          }
          return origRevokeObjectURL.apply(this, arguments);
        };
      }
    }
  }

  /**
   * Measure bytes-per-media-second directly at the SourceBuffer. This is the
   * most reliable bitrate signal available without player internals, and it
   * works even when cross-origin responses hide their size from Resource
   * Timing.
   */
  function instrumentSourceBuffer(sb, record) {
    const origAppend = sb.appendBuffer;
    if (typeof origAppend !== 'function') return;

    sb.appendBuffer = function appendBuffer(chunk) {
      let bytes = 0;
      let beforeEnd = null;
      try {
        bytes = chunk && typeof chunk.byteLength === 'number' ? chunk.byteLength : 0;
        beforeEnd = bufferedEnd(sb);
      } catch {
        /* ignore */
      }

      const result = origAppend.apply(this, arguments);

      try {
        if (bytes > 0) {
          const onUpdateEnd = () => {
            sb.removeEventListener('updateend', onUpdateEnd);
            try {
              const afterEnd = bufferedEnd(sb);
              const seconds = beforeEnd !== null && afterEnd !== null ? afterEnd - beforeEnd : null;
              recordAppend(record, bytes, seconds);
            } catch {
              /* ignore */
            }
          };
          sb.addEventListener('updateend', onUpdateEnd);
        }
      } catch {
        /* ignore */
      }
      return result;
    };

    const origChangeType = sb.changeType;
    if (typeof origChangeType === 'function') {
      sb.changeType = function changeType(mimeType) {
        const result = origChangeType.apply(this, arguments);
        try {
          record.mimeType = String(mimeType);
          post('mse', state.mse);
        } catch {
          /* ignore */
        }
        return result;
      };
    }
  }

  function bufferedEnd(sb) {
    const ranges = sb.buffered;
    if (!ranges || ranges.length === 0) return 0;
    return ranges.end(ranges.length - 1);
  }

  function recordAppend(record, bytes, seconds) {
    state.appends.push({
      bytes,
      // Init segments add no media time; keep them out of bitrate maths.
      seconds: Number.isFinite(seconds) && seconds > 0.05 ? seconds : null,
      at: performance.now(),
      kind: record.kind,
      mimeType: record.mimeType,
    });
    if (state.appends.length > MAX_APPENDS) state.appends.splice(0, state.appends.length - MAX_APPENDS);
    post('appends', state.appends.slice(-MAX_APPENDS));
  }

  // ---------------------------------------------------------------------------
  // EME — key system detection (never touches keys or licences)
  // ---------------------------------------------------------------------------

  function hookEme() {
    const nav = window.navigator;
    if (!nav || typeof nav.requestMediaKeySystemAccess !== 'function') return;
    const orig = nav.requestMediaKeySystemAccess;

    nav.requestMediaKeySystemAccess = function requestMediaKeySystemAccess(keySystem, configs) {
      try {
        if (keySystem && !state.drm.requested.includes(keySystem)) {
          state.drm.requested.push(String(keySystem));
          post('drm', state.drm);
        }
      } catch {
        /* ignore */
      }
      const promise = orig.apply(this, arguments);
      try {
        return promise.then((access) => {
          try {
            state.drm.keySystem = access.keySystem;
            const cfg = typeof access.getConfiguration === 'function' ? access.getConfiguration() : null;
            if (cfg) {
              const v = (cfg.videoCapabilities || [])[0];
              const a = (cfg.audioCapabilities || [])[0];
              state.drm.videoRobustness = (v && v.robustness) || null;
              state.drm.audioRobustness = (a && a.robustness) || null;
              state.drm.sessionTypes = cfg.sessionTypes || null;
              if (v && v.contentType) state.drm.videoContentType = v.contentType;
              if (a && a.contentType) state.drm.audioContentType = a.contentType;
            }
            post('drm', state.drm);
          } catch {
            /* ignore */
          }
          return access;
        });
      } catch {
        return promise;
      }
    };
  }

  // ---------------------------------------------------------------------------
  // CMCD — Common Media Client Data (CTA-5004)
  // ---------------------------------------------------------------------------

  /**
   * Keys worth keeping, with the unit they arrive in. CMCD sends durations and
   * rates in milliseconds and kilobits; everything else in this extension works
   * in seconds and bits, so the conversion happens here rather than in the view.
   */
  const CMCD_KEYS = {
    br: 'kbps',      // encoded bitrate of the object being requested
    bl: 'ms',        // buffer length the player believes it has
    tb: 'kbps',      // top bitrate the player would consider
    mtp: 'kbps',     // throughput the player measured
    d: 'ms',         // object duration
    dl: 'ms',        // deadline
    rtp: 'kbps',     // requested maximum throughput
    pr: 'number',    // playback rate
    ot: 'token',     // object type: v, a, av, m, i, c, tt, k, o
    sf: 'token',     // streaming format: d, h, s, o
    st: 'token',     // stream type: v (VOD) or l (live)
    sid: 'string',   // session id — what the CDN team needs to find this session
    cid: 'string',   // content id
    v: 'number',     // CMCD version
    su: 'boolean',   // this request is blocking startup
    bs: 'boolean',   // buffer starvation happened before this request
  };

  const SESSION_KEYS = ['sid', 'cid', 'sf', 'st', 'v'];

  /**
   * Parse one CMCD payload: a comma-separated list of key=value pairs where
   * strings are quoted, tokens are bare, and a bare key means the boolean true.
   * Commas inside quoted values must not split the list, which rules out a naive
   * split — session IDs are quoted and can contain anything.
   */
  function parseCmcdPayload(payload) {
    const out = {};
    if (!payload) return out;
    let key = '';
    let value = '';
    let inKey = true;
    let inQuotes = false;
    const commit = () => {
      const name = key.trim();
      if (name) out[name] = inKey ? true : coerceCmcd(name, value.trim());
      key = '';
      value = '';
      inKey = true;
    };
    for (let i = 0; i < payload.length; i += 1) {
      const char = payload[i];
      if (inQuotes) {
        if (char === '\\' && i + 1 < payload.length) {
          value += payload[i + 1];
          i += 1;
        } else if (char === '"') inQuotes = false;
        else value += char;
        continue;
      }
      if (char === '"') { inQuotes = true; continue; }
      if (char === '=' && inKey) { inKey = false; continue; }
      if (char === ',') { commit(); continue; }
      if (inKey) key += char;
      else value += char;
    }
    commit();
    return out;
  }

  function coerceCmcd(name, raw) {
    const unit = CMCD_KEYS[name];
    if (unit === 'ms' || unit === 'kbps' || unit === 'number') {
      const n = Number(raw);
      return Number.isFinite(n) ? n : raw;
    }
    if (unit === 'boolean') return !/^(false|0)$/i.test(raw);
    return raw;
  }

  /** Extract CMCD from a request's URL and headers, whichever mode is in use. */
  function collectCmcd(url, headers) {
    let payloads = [];
    let mode = null;
    try {
      const query = new URL(url, location.href).searchParams.get('CMCD');
      if (query) {
        payloads.push(query);
        mode = 'query';
      }
    } catch {
      /* not a parseable URL — nothing to read */
    }
    const headerValues = readCmcdHeaders(headers);
    if (headerValues.length) {
      payloads = payloads.concat(headerValues);
      mode = mode ? 'query+header' : 'header';
    }
    if (!payloads.length) return;

    const parsed = {};
    for (const payload of payloads) Object.assign(parsed, parseCmcdPayload(payload));
    if (!Object.keys(parsed).length) return;
    recordCmcd(parsed, mode);
  }

  /** CMCD-Object / -Request / -Session / -Status, from any Headers-like value. */
  function readCmcdHeaders(headers) {
    const found = [];
    if (!headers) return found;
    const take = (name, value) => {
      if (value && /^cmcd-(object|request|session|status)$/i.test(name)) found.push(String(value));
    };
    try {
      if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
        headers.forEach((value, name) => take(name, value)); // Headers
      } else if (Array.isArray(headers)) {
        for (const pair of headers) if (Array.isArray(pair)) take(pair[0], pair[1]);
      } else if (typeof headers === 'object') {
        for (const [name, value] of Object.entries(headers)) take(name, value);
      }
    } catch {
      /* a hostile headers object must not break the page's request */
    }
    return found;
  }

  function recordCmcd(parsed, mode) {
    const cmcd = state.cmcd;
    cmcd.seen = true;
    if (mode && !cmcd.modes.includes(mode)) cmcd.modes.push(mode);
    cmcd.updatedAt = Date.now();

    for (const [key, value] of Object.entries(parsed)) {
      if (!(key in CMCD_KEYS)) continue;
      cmcd.latest[key] = value;
      if (SESSION_KEYS.includes(key)) cmcd.session[key] = value;
    }
    if (parsed.bs === true) cmcd.starvations += 1;
    if (parsed.su === true) cmcd.startups += 1;

    // Only requests for media objects carry a meaningful buffer level; a manifest
    // request reports the same numbers but is not what the comparison is about.
    if (parsed.ot === undefined || /^(v|a|av)$/.test(String(parsed.ot))) {
      cmcd.samples.push({
        at: cmcd.updatedAt,
        bl: typeof parsed.bl === 'number' ? parsed.bl : null,
        mtp: typeof parsed.mtp === 'number' ? parsed.mtp : null,
        br: typeof parsed.br === 'number' ? parsed.br : null,
        ot: parsed.ot === undefined ? null : String(parsed.ot),
      });
      if (cmcd.samples.length > MAX_CMCD_SAMPLES) cmcd.samples.shift();
    }
    postCmcdThrottled();
  }

  // A low-latency stream requests parts several times a second; the panel polls at
  // 4 Hz at most, so posting every request would be pure noise on the channel.
  let cmcdPostTimer = null;
  function postCmcdThrottled() {
    if (cmcdPostTimer !== null) return;
    cmcdPostTimer = setTimeout(() => {
      cmcdPostTimer = null;
      post('cmcd', state.cmcd);
    }, 500);
  }

  // ---------------------------------------------------------------------------
  // DRM licence requests — timing only, never the body
  // ---------------------------------------------------------------------------

  const LICENSE_URL_PATTERN = /(licen[cs]e|licensing|\/wv\b|widevine|playready|fairplay|keydelivery|getkey|acquirelicense|drm.*\/(acquire|proxy))/i;

  /**
   * A licence round trip is often the largest single contributor to startup on a
   * protected stream, and it is invisible today. Only the URL, the method and the
   * timing are read — never a request or response body, which is where keys and
   * challenges live.
   */
  function isLicenseRequest(url, method) {
    if (!method || !/^post$/i.test(method)) return false;
    return LICENSE_URL_PATTERN.test(String(url || ''));
  }

  function recordLicenseRequest(url, startMs, status) {
    state.licenseRequests.push({
      url: String(url).split('?')[0],
      at: Date.now(),
      startMs,
      durationMs: Math.max(0, performance.now() - startMs),
      status: status == null ? null : status,
    });
    if (state.licenseRequests.length > MAX_LICENSE_REQUESTS) state.licenseRequests.shift();
    post('license', state.licenseRequests.slice(-MAX_LICENSE_REQUESTS));
  }

  // ---------------------------------------------------------------------------
  // Manifest capture (fetch + XHR) and Resource Timing
  // ---------------------------------------------------------------------------

  function hookFetch() {
    const origFetch = window.fetch;
    if (typeof origFetch !== 'function') return;

    window.fetch = function fetch(input, init) {
      let url = '';
      let method = 'GET';
      let headers = null;
      try {
        url = typeof input === 'string' ? input : input && input.url ? input.url : String(input || '');
        // A Request object carries its own method and headers; an init overrides.
        if (input && typeof input === 'object' && input.method) method = input.method;
        if (input && typeof input === 'object' && input.headers) headers = input.headers;
        if (init && init.method) method = init.method;
        if (init && init.headers) headers = init.headers;
      } catch {
        /* ignore */
      }
      // Read before the call: the request is already fully described, and this
      // must not delay it.
      const licenseStartMs = isLicenseRequest(url, method) ? performance.now() : null;
      try {
        collectCmcd(url, headers);
      } catch {
        /* observation must never break the page's request */
      }
      const promise = origFetch.apply(this, arguments);
      try {
        return promise.then((response) => {
          try {
            if (licenseStartMs !== null) recordLicenseRequest(url, licenseStartMs, response.status);
            inspectResponse(url || response.url, response);
          } catch {
            /* ignore */
          }
          return response;
        });
      } catch {
        return promise;
      }
    };
  }

  function inspectResponse(url, response) {
    if (!response || !response.ok) return;
    const contentType = response.headers ? response.headers.get('content-type') : null;
    const kind = quickKind(url, contentType);
    if (!kind) return;
    if (kind === 'hls-manifest' || kind === 'dash-manifest') {
      const length = Number(response.headers && response.headers.get('content-length'));
      if (Number.isFinite(length) && length > MAX_MANIFEST_BYTES) return;
      let clone;
      try {
        clone = response.clone();
      } catch {
        return; // body already consumed or unclonable — leave the page alone
      }
      clone
        .text()
        .then((text) => {
          if (text && text.length <= MAX_MANIFEST_BYTES) handleManifest(absolute(url), kind, text);
        })
        .catch(() => {});
    }
  }

  function hookXhr() {
    const XHR = window.XMLHttpRequest;
    if (!XHR || !XHR.prototype) return;
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;

    XHR.prototype.open = function open(method, url) {
      try {
        this.__vpiUrl = url;
        this.__vpiMethod = method;
        this.__vpiHeaders = {};
      } catch {
        /* ignore */
      }
      return origOpen.apply(this, arguments);
    };

    // Header-mode CMCD arrives through setRequestHeader, so the values have to be
    // collected as they are set — there is no way to read them back off an XHR.
    const origSetHeader = XHR.prototype.setRequestHeader;
    XHR.prototype.setRequestHeader = function setRequestHeader(name, value) {
      try {
        if (this.__vpiHeaders) this.__vpiHeaders[name] = value;
      } catch {
        /* ignore */
      }
      return origSetHeader.apply(this, arguments);
    };

    XHR.prototype.send = function send() {
      try {
        const xhr = this;
        const url = xhr.__vpiUrl;
        try {
          collectCmcd(url, xhr.__vpiHeaders);
        } catch {
          /* ignore */
        }
        if (isLicenseRequest(url, xhr.__vpiMethod)) {
          const startMs = performance.now();
          xhr.addEventListener('loadend', () => {
            try {
              recordLicenseRequest(url, startMs, xhr.status || null);
            } catch {
              /* ignore */
            }
          });
        }
        if (url && quickKind(url)) {
          xhr.addEventListener('load', () => {
            try {
              const kind = quickKind(url, xhr.getResponseHeader && xhr.getResponseHeader('content-type'));
              if (kind !== 'hls-manifest' && kind !== 'dash-manifest') return;
              const text = readXhrText(xhr);
              if (text && text.length <= MAX_MANIFEST_BYTES) handleManifest(absolute(url), kind, text);
            } catch {
              /* ignore */
            }
          });
        }
      } catch {
        /* ignore */
      }
      return origSend.apply(this, arguments);
    };
  }

  function readXhrText(xhr) {
    const type = xhr.responseType;
    if (type === '' || type === 'text') return xhr.responseText;
    if (type === 'arraybuffer' && xhr.response) return new TextDecoder('utf-8').decode(new Uint8Array(xhr.response));
    return null;
  }

  function observeResourceTiming() {
    if (typeof PerformanceObserver !== 'function') return;
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          try {
            const kind = quickKind(entry.name);
            if (!kind) continue;
            queueRequest({
              url: entry.name,
              kind,
              startMs: entry.startTime,
              durationMs: entry.duration,
              // Cross-origin responses without Timing-Allow-Origin report 0 here;
              // the service worker's Content-Length fills that gap.
              bytes: entry.transferSize || entry.encodedBodySize || 0,
              ttfbMs: entry.responseStart > 0 ? entry.responseStart - entry.startTime : null,
              source: 'resource-timing',
            });
          } catch {
            /* ignore */
          }
        }
      });
      observer.observe({ type: 'resource', buffered: true });
    } catch {
      /* Resource Timing unavailable — the service worker still reports requests */
    }
  }

  // ---------------------------------------------------------------------------
  // HLS parsing (PRD §46)
  // ---------------------------------------------------------------------------

  /** Parse `A=1,B="x,y"` attribute lists, respecting quoted commas. */
  function parseAttributes(input) {
    const attrs = {};
    let i = 0;
    while (i < input.length) {
      const eq = input.indexOf('=', i);
      if (eq === -1) break;
      const key = input.slice(i, eq).trim();
      i = eq + 1;
      let value;
      if (input[i] === '"') {
        const end = input.indexOf('"', i + 1);
        value = input.slice(i + 1, end === -1 ? input.length : end);
        i = (end === -1 ? input.length : end + 1) + 1;
      } else {
        let end = input.indexOf(',', i);
        if (end === -1) end = input.length;
        value = input.slice(i, end).trim();
        i = end + 1;
      }
      attrs[key.toUpperCase()] = value;
    }
    return attrs;
  }

  const KEY_SYSTEM_BY_UUID = {
    'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'com.widevine.alpha',
    '9a04f079-9840-4286-ab92-e65be0885f95': 'com.microsoft.playready',
    '94ce86fb-07ff-4f43-adb8-93d2fa968ca2': 'com.apple.fps',
    'e2719d58-a985-b3c9-781a-b030af78d30e': 'org.w3.clearkey',
    '1077efec-c0b2-4d02-ace3-3c1e52e2fb4b': 'org.w3.clearkey',
  };

  function parseHls(url, text) {
    const lines = text.split(/\r?\n/);
    const isMaster = /#EXT-X-STREAM-INF/i.test(text);

    if (isMaster) {
      const variants = [];
      const audioRenditions = [];
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (/^#EXT-X-STREAM-INF:/i.test(line)) {
          const attrs = parseAttributes(line.slice(line.indexOf(':') + 1));
          let uri = '';
          for (let j = i + 1; j < lines.length; j += 1) {
            const next = lines[j].trim();
            if (!next || next.startsWith('#')) continue;
            uri = next;
            i = j;
            break;
          }
          const resolution = attrs.RESOLUTION ? attrs.RESOLUTION.split('x') : null;
          variants.push({
            url: absolute(uri, url),
            bandwidth: Number(attrs.BANDWIDTH) || null,
            averageBandwidth: Number(attrs['AVERAGE-BANDWIDTH']) || null,
            width: resolution ? Number(resolution[0]) : null,
            height: resolution ? Number(resolution[1]) : null,
            frameRate: attrs['FRAME-RATE'] ? Number(attrs['FRAME-RATE']) : null,
            codecs: attrs.CODECS || null,
            videoRange: attrs['VIDEO-RANGE'] || null,
          });
        } else if (/^#EXT-X-MEDIA:/i.test(line)) {
          const attrs = parseAttributes(line.slice(line.indexOf(':') + 1));
          if ((attrs.TYPE || '').toUpperCase() === 'AUDIO') {
            audioRenditions.push({
              name: attrs.NAME || null,
              language: attrs.LANGUAGE || null,
              channels: attrs.CHANNELS || null,
              groupId: attrs['GROUP-ID'] || null,
              default: /yes/i.test(attrs.DEFAULT || ''),
            });
          }
        } else if (/^#EXT-X-SESSION-KEY:/i.test(line)) {
          collectHlsKeySystem(parseAttributes(line.slice(line.indexOf(':') + 1)));
        }
      }
      variants.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
      state.stream.hlsMaster = { url, variants: variants.slice(0, MAX_LADDER), audioRenditions };
      return;
    }

    // Media playlist: segment duration, live-ness and encryption method.
    let targetDuration = null;
    let partTarget = null;
    let endList = false;
    let keyMethod = null;
    let mediaSequence = null;
    // EXT-X-SERVER-CONTROL is how a stream states its own latency intent:
    // HOLD-BACK for standard playback, PART-HOLD-BACK for low latency.
    let holdBack = null;
    let partHoldBack = null;
    let canBlockReload = false;
    // EXT-X-PROGRAM-DATE-TIME anchors the playlist to wall-clock time, which is
    // what makes true end-to-end latency measurable rather than guessed.
    let pdtAnchorMs = null;
    let durationsAfterAnchor = 0;
    const durations = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (/^#EXT-X-TARGETDURATION:/i.test(line)) targetDuration = Number(line.split(':')[1]);
      else if (/^#EXT-X-MEDIA-SEQUENCE:/i.test(line)) mediaSequence = Number(line.split(':')[1]);
      else if (/^#EXT-X-SERVER-CONTROL:/i.test(line)) {
        const attrs = parseAttributes(line.slice(line.indexOf(':') + 1));
        const hb = Number(attrs['HOLD-BACK']);
        const phb = Number(attrs['PART-HOLD-BACK']);
        if (Number.isFinite(hb)) holdBack = hb;
        if (Number.isFinite(phb)) partHoldBack = phb;
        canBlockReload = /yes/i.test(attrs['CAN-BLOCK-RELOAD'] || '');
      }
      else if (/^#EXT-X-PART-INF:/i.test(line)) {
        const attrs = parseAttributes(line.slice(line.indexOf(':') + 1));
        partTarget = Number(attrs['PART-TARGET']) || null;
      } else if (/^#EXT-X-ENDLIST/i.test(line)) endList = true;
      else if (/^#EXT-X-PROGRAM-DATE-TIME:/i.test(line)) {
        const parsed = Date.parse(line.slice(line.indexOf(':') + 1).trim());
        if (Number.isFinite(parsed)) {
          pdtAnchorMs = parsed;
          durationsAfterAnchor = 0;
        }
      } else if (/^#EXTINF:/i.test(line)) {
        const d = parseFloat(line.slice(8));
        if (Number.isFinite(d)) {
          durations.push(d);
          if (pdtAnchorMs !== null) durationsAfterAnchor += d;
        }
      } else if (/^#EXT-X-KEY:/i.test(line)) {
        const attrs = parseAttributes(line.slice(line.indexOf(':') + 1));
        keyMethod = attrs.METHOD || keyMethod;
        collectHlsKeySystem(attrs);
      }
    }
    const segmentDuration = durations.length
      ? durations.slice(-10).reduce((a, b) => a + b, 0) / Math.min(durations.length, 10)
      : targetDuration;

    state.stream.hlsMedia = {
      url,
      segmentDuration: Number.isFinite(segmentDuration) ? segmentDuration : null,
      targetDuration: Number.isFinite(targetDuration) ? targetDuration : null,
      partTarget,
      live: !endList,
      segmentCount: durations.length,
      keyMethod: keyMethod && !/^none$/i.test(keyMethod) ? keyMethod : null,
      mediaSequence: Number.isFinite(mediaSequence) ? mediaSequence : null,
      holdBack,
      partHoldBack,
      canBlockReload,
      // Sequence number of the newest segment listed.
      lastSequence: Number.isFinite(mediaSequence) ? mediaSequence + Math.max(0, durations.length - 1) : null,
      // Wall-clock time of the end of the newest segment, from the PDT anchor
      // plus the durations that follow it.
      liveEdgeWallClockMs: pdtAnchorMs === null ? null : pdtAnchorMs + durationsAfterAnchor * 1000,
      programDateTimeMs: pdtAnchorMs,
    };
    // The media playlist currently being refreshed identifies the active rung.
    state.stream.activeVariantUrl = url;
  }

  function collectHlsKeySystem(attrs) {
    const format = attrs.KEYFORMAT || '';
    let system = null;
    const uuid = /urn:uuid:([0-9a-f-]{36})/i.exec(format);
    if (uuid) system = KEY_SYSTEM_BY_UUID[uuid[1].toLowerCase()] || `uuid:${uuid[1]}`;
    else if (/skd|streamingkeydelivery/i.test(format)) system = 'com.apple.fps';
    else if (/identity/i.test(format) || format === '') system = 'AES-128 (clear key)';
    if (system && !state.drm.fromManifest.includes(system)) {
      state.drm.fromManifest.push(system);
      post('drm', state.drm);
    }
  }

  // ---------------------------------------------------------------------------
  // DASH parsing (PRD §46)
  // ---------------------------------------------------------------------------

  function parseFrameRate(value) {
    if (!value) return null;
    const str = String(value).trim();
    if (str.includes('/')) {
      const [num, den] = str.split('/').map(Number);
      if (Number.isFinite(num) && Number.isFinite(den) && den !== 0) return num / den;
      return null;
    }
    const n = Number(str);
    return Number.isFinite(n) ? n : null;
  }

  /** ISO 8601 duration (PT1M30.5S) -> seconds. */
  function parseIsoDuration(value) {
    if (!value) return null;
    const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
      String(value).trim(),
    );
    if (!m) return null;
    const [, y, mo, d, h, mi, s] = m.map((x) => (x === undefined ? 0 : Number(x)));
    return y * 31536000 + mo * 2592000 + d * 86400 + h * 3600 + mi * 60 + s;
  }

  function parseDash(url, text) {
    let doc;
    try {
      doc = new DOMParser().parseFromString(text, 'application/xml');
    } catch {
      return;
    }
    const mpd = doc && doc.documentElement;
    if (!mpd || mpd.nodeName === 'parsererror' || !/MPD/i.test(mpd.nodeName)) return;

    const representations = [];
    let segmentDuration = null;
    const contentProtection = [];

    const adaptationSets = doc.getElementsByTagName('AdaptationSet');
    for (const set of Array.from(adaptationSets)) {
      const setMime = set.getAttribute('mimeType') || set.getAttribute('contentType') || '';
      const setFrameRate = parseFrameRate(set.getAttribute('frameRate'));
      const setCodecs = set.getAttribute('codecs');

      for (const cp of Array.from(set.getElementsByTagName('ContentProtection'))) {
        const scheme = (cp.getAttribute('schemeIdUri') || '').toLowerCase();
        const uuid = /urn:uuid:([0-9a-f-]{36})/i.exec(scheme);
        const named = uuid ? KEY_SYSTEM_BY_UUID[uuid[1].toLowerCase()] || `uuid:${uuid[1]}` : null;
        const value = named || (scheme.includes('mp4protection') ? `mp4protection (${cp.getAttribute('value') || 'cenc'})` : scheme);
        if (value && !contentProtection.includes(value)) contentProtection.push(value);
      }

      for (const template of Array.from(set.getElementsByTagName('SegmentTemplate'))) {
        const duration = Number(template.getAttribute('duration'));
        const timescale = Number(template.getAttribute('timescale')) || 1;
        if (Number.isFinite(duration) && duration > 0) segmentDuration = duration / timescale;
      }

      for (const rep of Array.from(set.getElementsByTagName('Representation'))) {
        const mime = rep.getAttribute('mimeType') || setMime;
        const codecs = rep.getAttribute('codecs') || setCodecs;
        const width = Number(rep.getAttribute('width')) || null;
        const height = Number(rep.getAttribute('height')) || null;
        const isVideo = /video/i.test(mime) || (!!width && !!height);
        const channels = rep.getElementsByTagName('AudioChannelConfiguration')[0];

        representations.push({
          id: rep.getAttribute('id') || null,
          type: isVideo ? 'video' : /audio/i.test(mime) ? 'audio' : 'other',
          bandwidth: Number(rep.getAttribute('bandwidth')) || null,
          width,
          height,
          frameRate: parseFrameRate(rep.getAttribute('frameRate')) || setFrameRate,
          codecs: codecs || null,
          audioSamplingRate: Number(rep.getAttribute('audioSamplingRate')) || null,
          audioChannels: channels ? Number(channels.getAttribute('value')) || null : null,
        });

        for (const template of Array.from(rep.getElementsByTagName('SegmentTemplate'))) {
          const duration = Number(template.getAttribute('duration'));
          const timescale = Number(template.getAttribute('timescale')) || 1;
          if (Number.isFinite(duration) && duration > 0) segmentDuration = duration / timescale;
        }
      }
    }

    representations.sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));

    const availabilityStartTime = Date.parse(mpd.getAttribute('availabilityStartTime') || '');

    // DASH states a latency target in ServiceDescription > Latency, in ms.
    let latencyTargetSec = null;
    let latencyMaxSec = null;
    const latencyEl = doc.getElementsByTagName('Latency')[0];
    if (latencyEl) {
      const target = Number(latencyEl.getAttribute('target'));
      const max = Number(latencyEl.getAttribute('max'));
      if (Number.isFinite(target)) latencyTargetSec = target / 1000;
      if (Number.isFinite(max)) latencyMaxSec = max / 1000;
    }

    state.stream.dash = {
      url,
      live: (mpd.getAttribute('type') || 'static').toLowerCase() === 'dynamic',
      // Anchors the media timeline to wall clock, so latency is measurable.
      availabilityStartTimeMs: Number.isFinite(availabilityStartTime) ? availabilityStartTime : null,
      timeShiftBufferDepth: parseIsoDuration(mpd.getAttribute('timeShiftBufferDepth')),
      latencyTargetSec,
      latencyMaxSec,
      minBufferTime: parseIsoDuration(mpd.getAttribute('minBufferTime')),
      mediaPresentationDuration: parseIsoDuration(mpd.getAttribute('mediaPresentationDuration')),
      suggestedPresentationDelay: parseIsoDuration(mpd.getAttribute('suggestedPresentationDelay')),
      profiles: mpd.getAttribute('profiles') || null,
      segmentDuration,
      representations: representations.slice(0, MAX_LADDER),
      contentProtection,
    };

    for (const system of contentProtection) {
      if (/^com\./.test(system) && !state.drm.fromManifest.includes(system)) state.drm.fromManifest.push(system);
    }
  }

  const manifestSeen = new Map(); // url -> last parse timestamp, to skip live refreshes

  function handleManifest(url, kind, text) {
    try {
      // Every refresh gets a cheap health record, before the parse throttle below:
      // cadence and staleness are measured in refreshes, so sampling half of them
      // would make a stalled playlist indistinguishable from a slow one.
      recordManifestRefresh(url, kind, text);

      // Live media playlists are re-fetched every few seconds; reparsing each
      // one is wasteful, so throttle per URL. Masters/MPDs parse on first sight
      // and then at most every 10s.
      const now = performance.now();
      const last = manifestSeen.get(url);
      if (last !== undefined && now - last < 5000) return;
      manifestSeen.set(url, now);
      if (manifestSeen.size > 200) manifestSeen.clear();

      if (kind === 'hls-manifest') parseHls(url, text);
      else if (kind === 'dash-manifest') parseDash(url, text);
      post('stream', state.stream);
      post('drm', state.drm);
    } catch {
      /* a manifest we cannot parse is reported as unavailable, not guessed at */
    }
  }

  // ---------------------------------------------------------------------------
  // Manifest health — the playlist watched over time, not just its latest state
  // ---------------------------------------------------------------------------

  /**
   * A refresh record, from regexes over the text rather than a full parse. This
   * runs on every single refresh of every playlist, so it has to be cheap: a live
   * player refreshes each media playlist every few seconds for hours.
   *
   * What it captures is exactly what the health checks need — how far the window
   * has advanced, how long the segments are, and whether a discontinuity appeared.
   */
  function recordManifestRefresh(url, kind, text) {
    if (!text) return;
    const record = { url, kind, at: Date.now() };

    if (kind === 'hls-manifest') {
      // A master playlist has variants and no segments; only media playlists
      // carry a sliding window worth watching.
      const isMedia = /#EXTINF:/i.test(text);
      if (!isMedia) {
        record.variants = (text.match(/#EXT-X-STREAM-INF:/gi) || []).length;
        record.isMaster = true;
      } else {
        const num = (pattern) => {
          const match = text.match(pattern);
          return match ? Number(match[1]) : null;
        };
        const durations = [];
        const extinf = /#EXTINF:\s*([\d.]+)/gi;
        let hit;
        while ((hit = extinf.exec(text)) !== null) {
          const value = Number(hit[1]);
          if (Number.isFinite(value)) durations.push(value);
        }
        record.isMaster = false;
        record.mediaSequence = num(/#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/i);
        record.discontinuitySequence = num(/#EXT-X-DISCONTINUITY-SEQUENCE:\s*(\d+)/i);
        record.targetDuration = num(/#EXT-X-TARGETDURATION:\s*([\d.]+)/i);
        record.segmentCount = durations.length;
        record.maxSegmentDuration = durations.length ? Math.max(...durations) : null;
        record.windowSeconds = durations.reduce((a, b) => a + b, 0) || null;
        record.discontinuities = (text.match(/#EXT-X-DISCONTINUITY(?![-])/gi) || []).length;
        record.endList = /#EXT-X-ENDLIST/i.test(text);
        // The sequence number of the newest segment listed: what must keep rising
        // on a healthy live stream.
        record.lastSequence = record.mediaSequence === null
          ? null
          : record.mediaSequence + Math.max(0, durations.length - 1);
      }
    } else if (kind === 'dash-manifest') {
      const attr = (name) => {
        const match = text.match(new RegExp(`${name}="([^"]+)"`, 'i'));
        return match ? match[1] : null;
      };
      record.isMaster = false;
      record.dynamic = /type="dynamic"/i.test(text);
      record.publishTime = attr('publishTime');
      record.publishTimeMs = record.publishTime ? Date.parse(record.publishTime) : null;
      record.minimumUpdatePeriod = attr('minimumUpdatePeriod');
      // On a timeline-based MPD this is the count that grows as the event runs.
      record.timelineEntries = (text.match(/<S[\s/>]/g) || []).length || null;
      record.representations = (text.match(/<Representation[\s>]/gi) || []).length || null;
    } else {
      return;
    }

    state.manifestRefreshes.push(record);
    if (state.manifestRefreshes.length > MAX_REFRESHES) state.manifestRefreshes.shift();
  }

  // ---------------------------------------------------------------------------
  // Player library detection
  // ---------------------------------------------------------------------------

  const PLAYER_PROBES = [
    ['hls.js', () => window.Hls && (window.Hls.version ? `hls.js ${window.Hls.version}` : 'hls.js')],
    ['dash.js', () => window.dashjs && (window.dashjs.Version ? `dash.js ${window.dashjs.Version}` : 'dash.js')],
    ['shaka-player', () => window.shaka && (window.shaka.Player && window.shaka.Player.version ? `shaka-player ${window.shaka.Player.version}` : 'shaka-player')],
    ['video.js', () => window.videojs && (window.videojs.VERSION ? `video.js ${window.videojs.VERSION}` : 'video.js')],
    ['jwplayer', () => window.jwplayer && 'JW Player'],
    ['THEOplayer', () => window.THEOplayer && 'THEOplayer'],
    ['bitmovin', () => (window.bitmovin || window.bitmovinplayer) && 'Bitmovin'],
    ['clappr', () => window.Clappr && 'Clappr'],
    ['flowplayer', () => window.flowplayer && 'Flowplayer'],
    ['plyr', () => window.Plyr && 'Plyr'],
    ['radiant', () => window.RmpPlayer && 'Radiant Media Player'],
    ['castlabs', () => window.clpp && 'castLabs PRESTOplay'],
    ['agnoplay', () => window.Agnoplay && 'Agnoplay'],
  ];

  function detectPlayers() {
    const found = [];
    for (const [, probe] of PLAYER_PROBES) {
      try {
        const result = probe();
        if (result) found.push(result);
      } catch {
        /* a getter that throws just means "not this player" */
      }
    }
    state.players = found;
    return found;
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  try { hookMediaSource(); } catch { /* ignore */ }
  // Key IDs and their status only. Key values are never available to this code.
  try {
    const create = window.MediaKeys.prototype.createSession;
    window.MediaKeys.prototype.createSession = function createSession() {
      const session = create.apply(this, arguments);
      try {
        session.addEventListener('keystatuseschange', () => {
          session.keyStatuses.forEach((status, keyId) => {
            const bytes = ArrayBuffer.isView(keyId) ? new Uint8Array(keyId.buffer, keyId.byteOffset, keyId.byteLength) : new Uint8Array(keyId);
            const id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
            state.drm.keys = { ...state.drm.keys, [id]: status };
          });
          post('drm', state.drm);
        });
      } catch { /* observation only */ }
      return session;
    };
  } catch { /* no EME in this browser */ }

  try { hookEme(); } catch { /* ignore */ }
  try { hookFetch(); } catch { /* ignore */ }
  try { hookXhr(); } catch { /* ignore */ }
  try { observeResourceTiming(); } catch { /* ignore */ }

  // Player globals load asynchronously; re-probe a few times, then stop.
  let probes = 0;
  const probeTimer = setInterval(() => {
    probes += 1;
    const before = state.players.join('|');
    const after = detectPlayers().join('|');
    if (after !== before) post('players', state.players);
    if (probes >= 20) clearInterval(probeTimer);
  }, 1000);

  post('ready', { navigationStart: state.navigationStart });
})();
