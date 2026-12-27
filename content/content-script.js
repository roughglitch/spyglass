/**
 * Content script orchestrator (PRD §38).
 *
 * Responsibilities:
 *   1. discover <video> elements, including inside shadow roots;
 *   2. attach a VideoMonitor to each and pick the one to inspect;
 *   3. merge element stats, page-world facts and service-worker network data
 *      into one snapshot;
 *   4. derive the display model and drive the overlay;
 *   5. answer the popup.
 */
(() => {
  const VPI = globalThis.VPI;
  if (!VPI || !VPI.VideoMonitor || VPI.controller) return;

  const { fmt, metrics } = VPI;

  // openPanelOnActionClick is not used here, but it is carried through so a
  // settings write from this side cannot drop it.
  const DEFAULT_SETTINGS = { updateMs: 500, compact: false, autoEnable: false, openPanelOnActionClick: true, alerts: true };
  const HIDDEN_UPDATE_MS = 2000;
  const SCAN_INTERVAL_MS = 3000;

  const state = {
    monitors: new Map(), // HTMLVideoElement -> VideoMonitor
    selectedId: null,
    manualSelection: false,
    enabled: false,
    settings: { ...DEFAULT_SETTINGS },
    prefs: null,
    frameId: null,
    net: { requests: [], counts: null, cdn: null, protocolKinds: [], inFlight: null },
    // Rolling history for the sparklines, oldest → newest.
    history: { throughput: [], buffer: [], bitrate: [], inFlight: [] },
    // Active alerts by rule id, plus the log of the ones that fired.
    alerts: { active: new Map(), log: [], lastReported: '' },
    // Whole-session recording at 1 Hz: a 90-minute match needs more than the
    // 60 s the sparklines hold.
    session: { startedAt: null, samples: [], lastSampleAt: 0, truncated: 0 },
    overlay: null,
    timer: null,
    currentIntervalMs: null,
    lastSnapshot: null,
    lastView: null,
    port: null,
    portRetry: 0,
  };

  // ===========================================================================
  // Discovery & selection (PRD §38, §39)
  // ===========================================================================

  function deepFindVideos() {
    const found = [];
    const roots = [document];
    const seenRoots = new Set();

    while (roots.length) {
      const root = roots.pop();
      if (!root || seenRoots.has(root)) continue;
      seenRoots.add(root);
      let videos;
      try {
        videos = root.querySelectorAll('video');
      } catch {
        continue;
      }
      for (const video of videos) found.push(video);
      // Players are frequently wrapped in web components, so follow open
      // shadow roots too. Closed roots are unreachable by design.
      try {
        for (const el of root.querySelectorAll('*')) {
          if (el.shadowRoot) roots.push(el.shadowRoot);
        }
      } catch {
        /* ignore */
      }
    }
    return found;
  }

  function syncMonitors(videos) {
    let changed = false;

    for (const video of videos) {
      if (state.monitors.has(video)) continue;
      const monitor = new VPI.VideoMonitor(video);
      monitor.attach();
      state.monitors.set(video, monitor);
      changed = true;
    }

    for (const [video, monitor] of state.monitors) {
      if (video.isConnected) continue;
      monitor.detach();
      state.monitors.delete(video);
      if (state.selectedId === monitor.id) {
        state.selectedId = null;
        state.manualSelection = false;
      }
      changed = true;
    }

    if (changed) {
      chooseSelection();
      reportInventory();
    }
    return changed;
  }

  /** Largest visible video, preferring one that is actually playing (PRD §39). */
  function chooseSelection() {
    if (state.manualSelection && selectedMonitor()) return;
    let best = null;
    let bestScore = -1;
    for (const monitor of state.monitors.values()) {
      const info = monitor.describe();
      let score = Math.max(info.area, 1);
      if (!info.visible) score *= 0.05;
      if (!info.paused) score *= 4;
      if (info.width && info.height) score *= 2;
      if (info.readyState >= 2) score *= 1.5;
      if (score > bestScore) {
        bestScore = score;
        best = monitor;
      }
    }
    state.selectedId = best ? best.id : null;
  }

  function selectedMonitor() {
    if (!state.selectedId) return null;
    for (const monitor of state.monitors.values()) {
      if (monitor.id === state.selectedId) return monitor;
    }
    return null;
  }

  function rescan() {
    syncMonitors(deepFindVideos());
    chooseSelection();
    if (VPI.bridge) VPI.bridge.resync();
  }

  // Immediate detection: media events do not bubble, but capture-phase
  // listeners on the document still see them.
  for (const type of ['loadstart', 'loadedmetadata', 'play', 'playing']) {
    document.addEventListener(
      type,
      (event) => {
        const target = event.target;
        if (target && target.tagName === 'VIDEO' && !state.monitors.has(target)) {
          syncMonitors([...state.monitors.keys(), target]);
        }
      },
      true,
    );
  }

  const observer = new MutationObserver((records) => {
    let candidate = false;
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'VIDEO' || (node.querySelector && node.querySelector('video'))) {
          candidate = true;
          break;
        }
      }
      if (candidate) break;
    }
    if (candidate) rescan();
  });

  function startObserving() {
    const target = document.documentElement || document.body;
    if (target) observer.observe(target, { childList: true, subtree: true });
  }

  // ===========================================================================
  // Network data from the service worker (PRD §22)
  // ===========================================================================

  function connectPort() {
    if (state.port) return;
    try {
      const port = chrome.runtime.connect({ name: 'vpi-content' });
      state.port = port;
      state.portRetry = 0;

      port.onMessage.addListener((message) => {
        if (!message) return;
        if (message.type === 'hello') {
          state.frameId = message.frameId;
          reportInventory();
        } else if (message.type === 'network') {
          applyNetworkMessage(message.payload);
        }
      });

      port.onDisconnect.addListener(() => {
        state.port = null;
        void chrome.runtime.lastError; // back/forward cache closes the port
        // The MV3 service worker can be torn down at any time; reconnect with a
        // short backoff so network stats resume on their own.
        const delay = Math.min(1000 * 2 ** state.portRetry, 15000);
        state.portRetry += 1;
        setTimeout(() => {
          if (state.enabled || state.monitors.size) connectPort();
        }, delay);
      });
    } catch {
      state.port = null;
    }
  }

  /**
   * The service worker pushes deltas rather than the whole request list, so the
   * content script accumulates them. `reset` arrives on navigation.
   */
  function applyNetworkMessage(payload) {
    if (!payload) return;
    if (payload.reset) state.net.requests = [];
    if (Array.isArray(payload.requests) && payload.requests.length) {
      state.net.requests.push(...payload.requests);
      const overflow = state.net.requests.length - 250;
      if (overflow > 0) state.net.requests.splice(0, overflow);
    }
    if (payload.counts) state.net.counts = payload.counts;
    if (payload.cdn !== undefined) state.net.cdn = payload.cdn;
    if (Array.isArray(payload.protocolKinds)) state.net.protocolKinds = payload.protocolKinds;
    if (payload.inFlight) state.net.inFlight = payload.inFlight;
  }

  function reportInventory() {
    const videos = [];
    for (const monitor of state.monitors.values()) videos.push(monitor.describe());
    try {
      if (state.port) {
        state.port.postMessage({ type: 'videos', videos: videos.length, selectedId: state.selectedId });
      }
    } catch {
      /* port died; the reconnect handler deals with it */
    }
  }

  /**
   * Merge Resource Timing entries (page world) with webRequest records (service
   * worker). Resource Timing has accurate durations; webRequest contributes
   * Content-Length and response headers for cross-origin responses that expose
   * neither. Times are normalised to the page's performance timeline.
   */
  function mergedRequests() {
    const byUrl = new Map();
    const pageRequests = (VPI.bridge && VPI.bridge.state.requests) || [];

    for (const entry of pageRequests) {
      byUrl.set(entry.url, {
        url: entry.url,
        kind: entry.kind,
        startMs: entry.startMs,
        durationMs: entry.durationMs || null,
        bytes: entry.bytes || null,
        ttfbMs: entry.ttfbMs != null ? entry.ttfbMs : null,
        host: fmt.hostOf(entry.url),
        source: 'resource-timing',
      });
    }

    const swRequests = state.net.requests || [];
    for (const entry of swRequests) {
      // Only this frame's requests, unless we cannot tell frames apart.
      if (state.frameId != null && entry.frameId != null && entry.frameId !== state.frameId) continue;
      const startMs = entry.startedAt - performance.timeOrigin;
      const existing = byUrl.get(entry.url);
      if (existing) {
        if (!existing.bytes && entry.bytes) existing.bytes = entry.bytes;
        if (!existing.durationMs && entry.durationMs) existing.durationMs = entry.durationMs;
        existing.status = entry.status;
        existing.mime = entry.mime || existing.mime;
        existing.fromCache = entry.fromCache;
        if (!existing.kind && entry.kind) existing.kind = entry.kind;
      } else {
        byUrl.set(entry.url, {
          url: entry.url,
          kind: entry.kind,
          startMs,
          durationMs: entry.durationMs || null,
          bytes: entry.bytes || null,
          ttfbMs: null,
          host: entry.host || fmt.hostOf(entry.url),
          status: entry.status,
          mime: entry.mime || null,
          fromCache: entry.fromCache,
          source: 'webRequest',
        });
      }
    }

    const list = Array.from(byUrl.values()).sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
    return list.slice(-150);
  }

  // ===========================================================================
  // CMCD — the player's own account of itself
  // ===========================================================================

  /**
   * Every other number in this extension is our measurement. CMCD is the player's,
   * and the gap between the two is the diagnosis: if we measure 12 Mbps of
   * throughput while the player believes it has 3, the fault is in its estimator,
   * not the network.
   *
   * Units are normalised here — CMCD speaks milliseconds and kilobits.
   */
  function deriveCmcd(page, video, network) {
    const raw = page.cmcd;
    if (!raw || !raw.seen) {
      return {
        seen: false,
        reason: 'the player does not send CMCD, or has it disabled',
        session: {}, player: {}, comparison: [], starvations: 0, startups: 0, modes: [],
      };
    }

    const latest = raw.latest || {};
    const player = {
      bufferSeconds: typeof latest.bl === 'number' ? latest.bl / 1000 : null,
      throughputBps: typeof latest.mtp === 'number' ? latest.mtp * 1000 : null,
      bitrateBps: typeof latest.br === 'number' ? latest.br * 1000 : null,
      topBitrateBps: typeof latest.tb === 'number' ? latest.tb * 1000 : null,
      requestedMaxBps: typeof latest.rtp === 'number' ? latest.rtp * 1000 : null,
      objectDurationSec: typeof latest.d === 'number' ? latest.d / 1000 : null,
      playbackRate: typeof latest.pr === 'number' ? latest.pr : null,
      objectType: latest.ot || null,
      streamFormat: latest.sf || null,
      streamType: latest.st || null,
    };

    // Side by side, with a verdict only where a disagreement is meaningful.
    const comparison = [
      compareValue('Buffer', player.bufferSeconds, video.bufferAhead, {
        format: (v) => fmt.secs(v, 1),
        // A CMCD value is stamped when a request was issued, so a couple of
        // seconds of skew is normal rather than a disagreement.
        tolerance: 2.5,
        unit: 's',
      }),
      compareValue('Throughput', player.throughputBps, network.throughputBps, {
        format: (v) => fmt.bitrate(v, true),
        // Estimators legitimately differ; only a factor of two is worth flagging.
        ratio: 2,
      }),
      compareValue('Bitrate', player.bitrateBps, video.measuredVideoBitrate, {
        format: (v) => fmt.bitrate(v, true),
        ratio: 1.6,
      }),
    ].filter(Boolean);

    return {
      seen: true,
      reason: null,
      modes: raw.modes || [],
      updatedAt: raw.updatedAt || null,
      session: {
        sessionId: raw.session && raw.session.sid ? String(raw.session.sid) : null,
        contentId: raw.session && raw.session.cid ? String(raw.session.cid) : null,
        format: describeCmcdFormat(raw.session && raw.session.sf),
        type: describeCmcdType(raw.session && raw.session.st),
        version: raw.session && raw.session.v ? raw.session.v : null,
      },
      player,
      comparison,
      starvations: raw.starvations || 0,
      startups: raw.startups || 0,
      samples: (raw.samples || []).slice(-30),
    };
  }

  /**
   * One row of "what the player thinks" against "what we measured". `tolerance`
   * is an absolute allowance, `ratio` a multiplicative one — buffer skew is a
   * fixed few seconds, while throughput estimates differ proportionally.
   */
  function compareValue(label, playerValue, measuredValue, options) {
    if (playerValue == null && measuredValue == null) return null;
    const format = options.format || String;
    const row = {
      label,
      player: playerValue == null ? fmt.UNAVAILABLE : format(playerValue),
      measured: measuredValue == null ? fmt.UNAVAILABLE : format(measuredValue),
      tone: 'dim',
      note: null,
    };
    if (playerValue == null || measuredValue == null) return row;

    if (options.tolerance != null) {
      const delta = Math.abs(playerValue - measuredValue);
      if (delta > options.tolerance) {
        row.tone = 'warn';
        row.note = `${fmt.fixed(delta, 1)}${options.unit || ''} apart`;
      }
    } else if (options.ratio != null && playerValue > 0 && measuredValue > 0) {
      const ratio = Math.max(playerValue, measuredValue) / Math.min(playerValue, measuredValue);
      if (ratio > options.ratio) {
        row.tone = 'warn';
        row.note = `${fmt.fixed(ratio, 1)}x apart`;
      }
    }
    return row;
  }

  const CMCD_FORMATS = { d: 'MPEG-DASH', h: 'HLS', s: 'Smooth', o: 'Other' };
  const CMCD_TYPES = { v: 'VOD', l: 'Live' };
  const describeCmcdFormat = (value) => (value ? CMCD_FORMATS[String(value)] || String(value) : null);
  const describeCmcdType = (value) => (value ? CMCD_TYPES[String(value)] || String(value) : null);

  // ===========================================================================
  // Manifest health — the playlist over time
  // ===========================================================================

  // Three target durations without the window advancing is the HLS convention for
  // "this playlist is stale", and it is what a player uses to give up on a source.
  const STALE_MULTIPLIER = 3;

  /**
   * Watch the refresh history rather than the latest playlist. This is where
   * upstream failure shows up first: a packager that has stopped publishing leaves
   * the playlist frozen for seconds before the player's buffer drains and anything
   * else in this panel reacts. Rebuffering is the lagging indicator; a frozen
   * playlist is the leading one.
   */
  function deriveManifestHealth(page, stream) {
    const all = (page.manifestRefreshes || []).filter((r) => r && !r.isMaster);
    if (!all.length) {
      return { seen: false, reason: 'no manifest refreshes observed yet', issues: [], stale: null };
    }

    // Judge the playlist actually being refreshed, which is the active rendition.
    const url = all[all.length - 1].url;
    const history = all.filter((r) => r.url === url);
    const latest = history[history.length - 1];
    const isHls = latest.kind === 'hls-manifest';
    const live = isHls ? latest.endList !== true : latest.dynamic === true;

    const intervals = [];
    for (let i = 1; i < history.length; i += 1) intervals.push((history[i].at - history[i - 1].at) / 1000);
    const medianInterval = median(intervals);

    const issues = [];
    let advancedAt = history[0].at;
    let gaps = 0;
    let discontinuities = 0;

    for (let i = 1; i < history.length; i += 1) {
      const prev = history[i - 1];
      const next = history[i];
      if (isHls) {
        if (next.lastSequence != null && prev.lastSequence != null && next.lastSequence > prev.lastSequence) {
          advancedAt = next.at;
        }
        // The window jumped past segments we never saw listed: the player asked
        // for a playlist and whole segments had already rolled out of it.
        if (next.mediaSequence != null && prev.mediaSequence != null && prev.segmentCount != null
            && next.mediaSequence > prev.mediaSequence + prev.segmentCount) {
          gaps += 1;
        }
        if (next.discontinuitySequence != null && prev.discontinuitySequence != null
            && next.discontinuitySequence > prev.discontinuitySequence) {
          discontinuities += 1;
        }
      } else {
        if (next.publishTimeMs && prev.publishTimeMs && next.publishTimeMs > prev.publishTimeMs) advancedAt = next.at;
        else if (next.timelineEntries && prev.timelineEntries && next.timelineEntries !== prev.timelineEntries) advancedAt = next.at;
      }
    }

    const targetDuration = isHls ? latest.targetDuration : null;
    const staleSeconds = (Date.now() - advancedAt) / 1000;
    const staleLimit = targetDuration ? targetDuration * STALE_MULTIPLIER : Math.max(12, (medianInterval || 4) * 4);
    // One refresh proves nothing about advancement, so require a little history.
    const stale = live && history.length >= 3 && staleSeconds > staleLimit
      ? { seconds: staleSeconds, limit: staleLimit }
      : null;

    if (stale) {
      issues.push({
        id: 'stale',
        severity: 'bad',
        text: `playlist has not advanced for ${Math.round(staleSeconds)}s (limit ${fmt.fixed(staleLimit, 0)}s)`,
      });
    }
    if (gaps) {
      issues.push({ id: 'gap', severity: 'bad', text: `${gaps} media-sequence gap${gaps === 1 ? '' : 's'} — segments rolled out before the player fetched them` });
    }
    if (discontinuities) {
      issues.push({ id: 'discontinuity', severity: 'warn', text: `${discontinuities} discontinuit${discontinuities === 1 ? 'y' : 'ies'} appeared upstream` });
    }
    if (isHls && targetDuration && latest.maxSegmentDuration != null
        && latest.maxSegmentDuration > targetDuration + 0.5) {
      issues.push({
        id: 'duration',
        severity: 'warn',
        text: `a segment runs ${fmt.fixed(latest.maxSegmentDuration, 2)}s against a declared target of ${fmt.fixed(targetDuration, 0)}s`,
      });
    }
    if (live && targetDuration && medianInterval != null && medianInterval > targetDuration * 1.5 && history.length >= 4) {
      issues.push({
        id: 'cadence',
        severity: 'warn',
        text: `the player refreshes every ${fmt.fixed(medianInterval, 1)}s for ${fmt.fixed(targetDuration, 0)}s segments — slower than the stream expects`,
      });
    }

    return {
      seen: true,
      reason: null,
      url,
      kind: latest.kind,
      live,
      refreshes: history.length,
      medianIntervalSec: medianInterval,
      targetDuration,
      windowSeconds: isHls ? latest.windowSeconds : null,
      segmentCount: isHls ? latest.segmentCount : null,
      lastSequence: isHls ? latest.lastSequence : null,
      lastAdvanceSecondsAgo: staleSeconds,
      stale,
      gaps,
      discontinuities,
      issues,
    };
  }

  function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  // ===========================================================================
  // Startup breakdown
  // ===========================================================================

  /**
   * Startup as one number says how bad it was; the breakdown says where it went.
   * Channel-change time is a headline KPI for live services, and "4.2 s" is not
   * actionable while "3.1 s of it was the licence round trip" is.
   *
   * Every stage is measured relative to `performance.timeOrigin`, the same clock
   * Resource Timing uses, so the arithmetic is exact rather than correlated.
   */
  function deriveStartup(page, video, requests) {
    const stages = [];
    const firstOf = (predicate) => {
      const matches = requests.filter((r) => predicate(r) && Number.isFinite(r.startMs));
      if (!matches.length) return null;
      return matches.reduce((a, b) => (a.startMs <= b.startMs ? a : b));
    };

    const manifest = firstOf((r) => r.kind === 'hls-manifest' || r.kind === 'dash-manifest' || r.kind === 'smooth-manifest');
    const segment = firstOf((r) => metrics.isSegment(r.kind) || r.kind === 'media-file');
    const license = (page.licenseRequests || [])[0] || null;
    const firstFrameMs = video.firstFrameAtMs != null ? video.firstFrameAtMs : null;

    const push = (label, fromMs, toMs, title) => {
      if (fromMs == null || toMs == null || toMs < fromMs) return;
      stages.push({ label, ms: toMs - fromMs, title });
    };

    if (manifest) {
      push('Page to manifest', 0, manifest.startMs, 'From navigation to the first manifest request — the page\u2019s own load time and the player\u2019s initialisation.');
      const manifestDone = manifest.startMs + (manifest.durationMs || 0);
      if (segment) {
        push('Manifest to first segment', manifestDone, segment.startMs,
          'Parsing the manifest and deciding which rung to start on. A long gap here usually means a multi-level manifest chain.');
      }
    }
    if (license && manifest) {
      stages.push({
        label: 'Licence round trip',
        ms: license.durationMs,
        title: 'Time to acquire the DRM licence. Only the timing is read — never the request or the licence itself.',
      });
    }
    if (segment && firstFrameMs != null) {
      push('First segment to first frame', segment.startMs, firstFrameMs,
        'Downloading and decoding enough media to render. This is where a slow CDN edge or an expensive codec shows up.');
    }

    const total = video.startupMs;
    return {
      totalMs: total,
      unavailableReason: total == null ? video.startupUnavailableReason || 'not measured' : null,
      stages,
      licenceMs: license ? license.durationMs : null,
      // The stages are independently measured, so they will not sum exactly to the
      // total. Say so rather than quietly scaling them to fit.
      accountedMs: stages.reduce((sum, stage) => sum + stage.ms, 0),
    };
  }

  // ===========================================================================
  // Decode capability
  // ===========================================================================

  // decodingInfo() is async and the answer never changes for a given rung, so it
  // is asked once and cached for the life of the frame.
  const decodeCache = new Map();
  let decodePending = 0;

  /**
   * Ask the platform whether it can play each rung *smoothly*, which is what turns
   * "you are watching 720p on a 1080p ladder" into either "your machine cannot
   * decode 1080p" or "the player chose not to". Two very different bugs.
   */
  function requestDecodeInfo(entries) {
    if (!navigator.mediaCapabilities || typeof navigator.mediaCapabilities.decodingInfo !== 'function') return;
    for (const entry of entries) {
      const key = decodeKey(entry);
      if (!key || decodeCache.has(key)) continue;
      // A burst of parallel queries on a 12-rung ladder is pointless; the answers
      // are needed within a second or two, not immediately.
      if (decodePending > 3) return;
      decodeCache.set(key, { state: 'pending' });
      decodePending += 1;
      let configuration;
      try {
        configuration = {
          type: 'media-source',
          video: {
            contentType: `video/mp4; codecs="${metrics.parseMimeCodecs(`video/mp4; codecs="${entry.codecs}"`).video || entry.codecs}"`,
            width: entry.width,
            height: entry.height,
            bitrate: Math.round(entry.peakBandwidth || entry.bandwidth),
            framerate: entry.frameRate || 25,
          },
        };
      } catch {
        decodeCache.set(key, { state: 'unavailable' });
        decodePending -= 1;
        continue;
      }
      navigator.mediaCapabilities
        .decodingInfo(configuration)
        .then((info) => {
          decodeCache.set(key, {
            state: 'known',
            supported: !!info.supported,
            smooth: !!info.smooth,
            powerEfficient: !!info.powerEfficient,
          });
        })
        .catch(() => decodeCache.set(key, { state: 'unavailable' }))
        .finally(() => { decodePending -= 1; });
    }
  }

  function decodeKey(entry) {
    if (!entry || !entry.codecs || !entry.width || !entry.height) return null;
    return `${entry.codecs}|${entry.width}x${entry.height}@${entry.frameRate || 0}|${Math.round(entry.peakBandwidth || entry.bandwidth || 0)}`;
  }

  function decodeInfoFor(entry) {
    const key = decodeKey(entry);
    if (!key) return null;
    const cached = decodeCache.get(key);
    return cached && cached.state === 'known' ? cached : null;
  }

  // ===========================================================================
  // Threshold alerts
  // ===========================================================================

  /**
   * Conditions worth raising the alarm for, checked on every tick. A rule counts
   * only once its condition has held for `forMs`, so one noisy sample does not
   * light up the badge. The thresholds are the ones that matter for live sport,
   * and every one reads a value already on the snapshot — no new measurement and
   * no new permission.
   */
  const ALERT_RULES = [
    {
      id: 'rebuffering',
      severity: 'bad',
      forMs: 400,
      label: 'Rebuffering',
      test: (snap) => snap.video.state === 'Buffering',
      describe: () => 'playback stalled waiting for data',
    },
    {
      id: 'buffer-low',
      severity: 'warn',
      forMs: 2000,
      label: 'Buffer low',
      test: (snap) => snap.video.state === 'Playing'
        && Number.isFinite(snap.video.bufferAhead) && snap.video.bufferAhead < 1,
      describe: (snap) => `only ${snap.video.bufferAhead.toFixed(1)}s buffered ahead`,
    },
    {
      id: 'frame-drops',
      severity: 'bad',
      forMs: 2000,
      label: 'Dropping frames',
      // The rolling rate, not the session total: a burst at startup is not news,
      // a burst in the 80th minute is.
      test: (snap) => Number.isFinite(snap.video.recentDropRate) && snap.video.recentDropRate > 0.02,
      describe: (snap) => `${(snap.video.recentDropRate * 100).toFixed(1)}% of frames dropped in the last 10s`,
    },
    {
      id: 'latency',
      severity: 'warn',
      forMs: 5000,
      label: 'Behind live',
      // Either measure can trip it: the absolute latency against its band, or
      // the distance from the edge against the stream's own declared hold-back.
      test: (snap) => {
        const seconds = snap.stream.latency ? snap.stream.latency.seconds : null;
        const target = snap.stream.latencyTarget;
        if (latencyTone(seconds, !!(target && target.lowLatency)) === 'bad') return true;
        const verdict = holdBackVerdict(snap.video.liveEdgeDistance, target);
        return !!(verdict && verdict.tone === 'bad');
      },
      describe: (snap) => (snap.stream.latency && snap.stream.latency.seconds != null
        ? `live latency ${snap.stream.latency.seconds.toFixed(1)}s`
        : 'far behind the live edge'),
    },
    {
      id: 'downshift',
      severity: 'warn',
      forMs: 10000,
      label: 'Below optimal',
      // Ten seconds, because a switch right after a resize is expected and brief.
      test: (snap) => snap.video.state === 'Playing'
        && !!(snap.ladder && snap.ladder.optimal && snap.ladder.optimal.belowOptimal),
      describe: (snap) => {
        const base = `playing ${snap.video.videoHeight}p where ${snap.ladder.optimal.label} fits`;
        // If the platform says it cannot decode that rung smoothly, the player is
        // not at fault and the reader should not go looking at the player.
        const rung = (snap.ladder.entries || []).find((e) => e.height === snap.ladder.optimal.height);
        if (rung && rung.decode && !rung.decode.smooth) {
          return `${base} — but this machine cannot decode that rung smoothly`;
        }
        return base;
      },
    },
    {
      id: 'playlist-stale',
      severity: 'bad',
      forMs: 0,
      label: 'Playlist frozen',
      // The staleness measure already carries its own dwell — the playlist has to
      // have failed to advance for three target durations before it says so.
      // This is the leading indicator: it fires before the buffer drains.
      test: (snap) => !!(snap.manifestHealth && snap.manifestHealth.stale),
      describe: (snap) => `the live playlist has not advanced for ${Math.round(snap.manifestHealth.stale.seconds)}s — upstream has stopped publishing`,
    },
    {
      id: 'manifest-gap',
      severity: 'warn',
      forMs: 0,
      label: 'Segments missed',
      test: (snap) => !!(snap.manifestHealth && snap.manifestHealth.gaps > 0),
      describe: (snap) => `${snap.manifestHealth.gaps} media-sequence gap${snap.manifestHealth.gaps === 1 ? '' : 's'} — segments rolled out of the window before the player fetched them`,
    },
    {
      id: 'captions',
      severity: 'warn',
      forMs: 0,
      label: 'Captions stalled',
      test: (snap) => !!(snap.video.tracks && snap.video.tracks.caption && snap.video.tracks.caption.state === 'stalled'),
      describe: (snap) => `no new caption cues for ${Math.round(snap.video.tracks.caption.staleSeconds)}s`,
    },
  ];

  const ALERT_LOG_MAX = 60;

  /** Never let a describe() throw take the whole tick down. */
  function describeAlert(rule, snapshot) {
    try {
      return rule.describe(snapshot) || rule.label;
    } catch {
      return rule.label;
    }
  }

  /**
   * Evaluate every rule, maintain the active set, and append to the log the
   * moment a rule is confirmed. Returns what the surfaces render.
   */
  function evaluateAlerts(snapshot) {
    const alerts = state.alerts;
    if (!state.settings.alerts) {
      if (alerts.active.size) alerts.active.clear();
      reportAlerts(null, 0);
      return { enabled: false, active: [], worst: null, log: [] };
    }

    const now = Date.now();
    for (const rule of ALERT_RULES) {
      let firing = false;
      try {
        firing = Boolean(rule.test(snapshot));
      } catch {
        firing = false;
      }
      if (!firing) {
        alerts.active.delete(rule.id);
        continue;
      }
      let entry = alerts.active.get(rule.id);
      if (!entry) {
        entry = { since: now, confirmedAt: rule.forMs ? null : now, logged: false, rule };
        alerts.active.set(rule.id, entry);
      } else if (entry.confirmedAt === null && now - entry.since >= rule.forMs) {
        entry.confirmedAt = now;
      }
      if (entry.confirmedAt !== null && !entry.logged) {
        entry.logged = true;
        alerts.log.push({
          at: entry.confirmedAt,
          id: rule.id,
          label: rule.label,
          severity: rule.severity,
          detail: describeAlert(rule, snapshot),
          sessionSec: state.session.startedAt
            ? Math.round((entry.confirmedAt - state.session.startedAt) / 1000)
            : null,
        });
        if (alerts.log.length > ALERT_LOG_MAX) alerts.log.shift();
      }
    }

    const active = [];
    for (const entry of alerts.active.values()) {
      if (entry.confirmedAt === null) continue;
      active.push({
        id: entry.rule.id,
        label: entry.rule.label,
        severity: entry.rule.severity,
        detail: describeAlert(entry.rule, snapshot),
        sinceMs: now - entry.confirmedAt,
      });
    }
    // Worst first, so the badge and the first row agree.
    active.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'bad' ? -1 : 1));
    const worst = active.length ? active[0].severity : null;
    reportAlerts(worst, active.length);
    return { enabled: true, active, worst, log: alerts.log.slice() };
  }

  /**
   * Tell the service worker, so the toolbar badge carries the alarm even when no
   * surface is open. Only on change — the badge is throttled at that end anyway.
   */
  function reportAlerts(worst, count) {
    const fingerprint = `${worst || ''}:${count}`;
    if (fingerprint === state.alerts.lastReported) return;
    state.alerts.lastReported = fingerprint;
    try {
      if (state.port) state.port.postMessage({ type: 'alerts', worst, count });
    } catch {
      /* port died; the reconnect handler deals with it */
    }
  }

  // ===========================================================================
  // Snapshot assembly
  // ===========================================================================

  function buildSnapshot() {
    const monitor = selectedMonitor();
    if (!monitor) return null;

    const video = monitor.stats();
    const page = (VPI.bridge && VPI.bridge.state) || {};
    const requests = mergedRequests();

    const kinds = new Set();
    for (const request of requests) if (request.kind) kinds.add(request.kind);
    if (page.stream) {
      if (page.stream.hlsMaster || page.stream.hlsMedia) kinds.add('hls-manifest');
      if (page.stream.dash) kinds.add('dash-manifest');
    }

    const stream = deriveStream(page, video, kinds);
    const codecs = deriveCodecs(page, video, stream);
    const ladder = deriveLadder(page, video, codecs);
    const network = deriveNetwork(requests, stream);
    const drm = deriveDrm(page, video);
    const audio = deriveAudio(page, ladder, codecs, video, monitor.video);

    // Some streams only expose a sequence number in the segment URL (YouTube's
    // &sq=, for instance) rather than in a manifest.
    if (!stream.liveSequence) stream.liveSequence = sequenceFromRequests(requests);

    const streamUrls = deriveStreamUrls(video, stream, network, ladder, drm);
    const cmcd = deriveCmcd(page, video, network);
    const manifestHealth = deriveManifestHealth(page, stream);
    const startup = deriveStartup(page, video, requests);

    // Ask the platform about any rung we have not asked about yet, and attach
    // whatever has already come back.
    requestDecodeInfo(ladder.entries);
    for (const entry of ladder.entries) entry.decode = decodeInfoFor(entry);

    recordHistory(video, network, stream);
    const snapshot = {
      capturedAt: Date.now(),
      url: location.href,
      title: document.title,
      frameId: state.frameId,
      isTopFrame: window === window.top,
      videoCount: state.monitors.size,
      selectedId: monitor.id,
      video,
      stream,
      codecs,
      ladder,
      network,
      drm,
      audio,
      streamUrls,
      cmcd,
      manifestHealth,
      startup,
      players: page.players || [],
      quality: {
        label: metrics.qualityLabel(video.videoWidth, video.videoHeight, video.fps),
        tier: metrics.resolutionTier(video.videoWidth, video.videoHeight),
        nominalFps: metrics.nominalFps(video.fps),
      },
      session: {
        startedAt: state.session.startedAt,
        durationSec: state.session.startedAt ? Math.round((Date.now() - state.session.startedAt) / 1000) : 0,
        samples: state.session.samples.length,
        truncated: state.session.truncated,
      },
      history: {
        throughput: state.history.throughput.slice(),
        buffer: state.history.buffer.slice(),
        bitrate: state.history.bitrate.slice(),
        inFlight: state.history.inFlight.slice(),
      },
    };

    // Rules read the finished snapshot, so an alert can never disagree with the
    // number displayed next to it.
    snapshot.alerts = evaluateAlerts(snapshot);
    // After the alerts, so a row records what was firing at that second.
    recordSession(snapshot);
    snapshot.session.samples = state.session.samples.length;
    snapshot.session.durationSec = state.session.startedAt
      ? Math.round((Date.now() - state.session.startedAt) / 1000) : 0;
    snapshot.session.startedAt = state.session.startedAt;
    return snapshot;
  }

  const HISTORY_SAMPLES = 120;
  // 1 Hz for four hours. Each sample is a flat array of numbers, so the cost is
  // a few hundred KB rather than a few MB of object overhead.
  const SESSION_MAX_SAMPLES = 14400;
  const SESSION_INTERVAL_MS = 1000;

  /**
   * Record one row per second for the whole session, so a problem can be located
   * after the fact instead of only watched live. Called from buildSnapshot, which
   * means it records whichever surface is polling — overlay, panel or popup.
   */
  function recordSession(snapshot) {
    const session = state.session;
    const now = Date.now();
    if (session.startedAt === null) session.startedAt = now;
    if (now - session.lastSampleAt < SESSION_INTERVAL_MS) return;
    session.lastSampleAt = now;

    const { video, stream, network } = snapshot;
    const round = (v, digits = 2) => (Number.isFinite(v) ? Number(v.toFixed(digits)) : null);
    session.samples.push([
      Math.round((now - session.startedAt) / 1000),          // 0 seconds into the session
      round(video.fps, 2),                                    // 1
      video.videoHeight || null,                              // 2
      round(video.bufferAhead, 2),                            // 3
      stream.latency ? round(stream.latency.seconds, 2) : null, // 4
      round(video.liveEdgeDistance, 2),                       // 5
      network.throughputBps ? Math.round(network.throughputBps) : null, // 6
      video.measuredVideoBitrate ? Math.round(video.measuredVideoBitrate) : null, // 7
      video.droppedFrames == null ? null : video.droppedFrames, // 8
      video.rebufferCount,                                    // 9
      video.state,                                            // 10
      // 11: what was firing at this second, so a CSV row explains itself.
      snapshot.alerts && snapshot.alerts.active.length
        ? snapshot.alerts.active.map((a) => a.id).join('|')
        : '',
      // 12-13: the player's own view alongside ours, so the comparison survives
      // into the export rather than only existing live in the panel.
      snapshot.cmcd && snapshot.cmcd.player.bufferSeconds != null
        ? round(snapshot.cmcd.player.bufferSeconds, 2) : null,
      snapshot.cmcd && snapshot.cmcd.player.throughputBps != null
        ? Math.round(snapshot.cmcd.player.throughputBps) : null,
    ]);
    if (session.samples.length > SESSION_MAX_SAMPLES) {
      session.samples.shift();
      session.truncated += 1;
    }
  }

  const SESSION_COLUMNS = ['t_seconds', 'fps', 'height', 'buffer_ahead_s', 'live_latency_s',
    'behind_live_edge_s', 'throughput_bps', 'video_bitrate_bps', 'dropped_frames', 'rebuffers', 'state', 'alerts',
    'player_buffer_s', 'player_throughput_bps'];

  /** The session as CSV, which is what a spreadsheet or a report wants. */
  function sessionCsv(snapshot) {
    const rows = [SESSION_COLUMNS.join(',')];
    for (const sample of state.session.samples) {
      rows.push(sample.map((v) => (v === null || v === undefined ? '' : String(v))).join(','));
    }
    const meta = [
      `# Spyglass session — ${snapshot.url}`,
      `# started ${new Date(state.session.startedAt || Date.now()).toISOString()}`,
      `# samples ${state.session.samples.length}${state.session.truncated ? ` (${state.session.truncated} older rows dropped)` : ''}`,
    ];
    return `${meta.join('\n')}\n${rows.join('\n')}\n`;
  }

  /** One sample per tick, for the sparklines. Nulls are kept as gaps. */
  function recordHistory(video, network, stream) {
    const push = (series, value) => {
      series.push(Number.isFinite(value) ? value : null);
      if (series.length > HISTORY_SAMPLES) series.splice(0, series.length - HISTORY_SAMPLES);
    };
    push(state.history.throughput, network.throughputBps);
    push(state.history.buffer, video.bufferAhead);
    push(state.history.bitrate, video.measuredVideoBitrate || stream.appendBitrate);
    push(state.history.inFlight, network.inFlightBytes);
  }

  /** Sequence number carried in a segment URL, newest request first. */
  function sequenceFromRequests(requests) {
    for (let i = requests.length - 1; i >= 0; i -= 1) {
      const request = requests[i];
      if (!metrics.isSegment(request.kind)) continue;
      const match = /[?&](?:sq|seq|segment)=(\d+)/i.exec(request.url);
      if (match) return { value: Number(match[1]), source: 'segment URL' };
    }
    return null;
  }

  /**
   * The SourceBuffers belonging to *this* video element, resolved through the
   * blob URL it was handed. When a page runs several players and we cannot tell
   * which MediaSource is ours, return an empty list — reporting another
   * player's codec would be a guess (PRD §51).
   */
  function scopedSourceBuffers(page, video) {
    const mse = page.mse;
    if (!mse) return [];
    // A MediaStream (WebRTC, captureStream) is never fed by a SourceBuffer.
    if (video.srcObjectKind === 'MediaStream') return [];
    // Nor is a plain progressive file.
    if (!video.usesBlobUrl && video.srcObjectKind !== 'other') return [];

    const byInstance = mse.byInstance || {};
    const msId = mse.blobUrls ? mse.blobUrls[video.currentSrc || ''] : undefined;
    if (msId !== undefined && byInstance[msId]) return byInstance[msId];

    // A blob URL we could not map — createObjectURL may have run before the
    // hook, or in another realm. Attribution is only safe with one MediaSource.
    const ids = Object.keys(byInstance);
    if (ids.length === 1) return byInstance[ids[0]];
    if (!ids.length) return mse.sourceBuffers || [];
    return [];
  }

  function deriveStream(page, video, kinds) {
    const hlsMaster = page.stream && page.stream.hlsMaster;
    const hlsMedia = page.stream && page.stream.hlsMedia;
    const dash = page.stream && page.stream.dash;

    const buffers = scopedSourceBuffers(page, video);
    const isMse = buffers.length > 0 || ((video.usesBlobUrl || video.srcObjectKind === 'other') && !!(page.mse && page.mse.used));

    let protocol;
    if (video.srcObjectKind === 'MediaStream') {
      // The element is fed frames directly, so nothing on the network describes
      // it — reporting the page's HLS/DASH traffic here would be wrong.
      protocol = 'MediaStream (WebRTC / captureStream)';
    } else {
      protocol = metrics.protocolFromRequests(kinds);
      if (hlsMaster || hlsMedia) protocol = 'HLS';
      else if (dash) protocol = 'MPEG-DASH';
      else if (isMse && (!protocol || protocol === 'Progressive media file')) {
        // MSE proves the media is being appended in pieces, whatever the request
        // URLs look like. Byte-range requests against a single .mp4 (DASH
        // SegmentBase) and extensionless URLs (googlevideo /videoplayback) both
        // look like whole-file fetches, so a "progressive file" verdict here
        // would contradict MSE: Yes.
        protocol = 'MSE (unidentified)';
      } else if (!protocol && video.currentSrc) {
        if (/\.mp4(\?|$)/i.test(video.currentSrc)) protocol = 'Progressive MP4';
        else if (/\.webm(\?|$)/i.test(video.currentSrc)) protocol = 'Progressive WebM';
      }
    }

    let segmentDuration = null;
    if (hlsMedia && hlsMedia.segmentDuration) segmentDuration = hlsMedia.segmentDuration;
    else if (dash && dash.segmentDuration) segmentDuration = dash.segmentDuration;
    else {
      // Fall back to the media time each SourceBuffer append added.
      const seconds = (page.appends || []).map((a) => a.seconds).filter((s) => Number.isFinite(s) && s > 0);
      if (seconds.length >= 3) {
        const sorted = seconds.slice(-8).sort((a, b) => a - b);
        segmentDuration = sorted[Math.floor(sorted.length / 2)];
      }
    }

    // Bytes appended per second of media, measured at the SourceBuffer.
    let appendBitrate = null;
    const videoAppends = (page.appends || []).filter((a) => (a.kind === 'video' || a.kind === 'muxed') && a.seconds);
    if (videoAppends.length >= 2) {
      const recent = videoAppends.slice(-6);
      const bytes = recent.reduce((sum, a) => sum + a.bytes, 0);
      const seconds = recent.reduce((sum, a) => sum + a.seconds, 0);
      if (seconds > 0) appendBitrate = (bytes * 8) / seconds;
    }

    const live = video.live || (hlsMedia ? hlsMedia.live : false) || (dash ? dash.live : false);
    const latency = deriveLiveLatency(video, hlsMedia, dash, live);
    const latencyTarget = deriveLatencyTarget(hlsMedia, dash, live);

    return {
      protocol,
      latency,
      latencyTarget,
      liveSequence: deriveLiveSequence(hlsMedia),
      mse: isMse,
      mseSupported: !!(page.mse && page.mse.supported),
      sourceBuffers: buffers,
      live,
      segmentDuration,
      appendBitrate,
      manifestUrl: (hlsMaster && hlsMaster.url) || (dash && dash.url) || (hlsMedia && hlsMedia.url) || null,
      mediaPlaylistUrl: (hlsMedia && hlsMedia.url) || null,
      partTarget: hlsMedia ? hlsMedia.partTarget : null,
      dashProfiles: dash ? dash.profiles : null,
      minBufferTime: dash ? dash.minBufferTime : null,
      suggestedPresentationDelay: dash ? dash.suggestedPresentationDelay : null,
    };
  }

  /**
   * True end-to-end live latency, i.e. how far behind real time the frame on
   * screen is. `video.seekable` alone cannot answer this: it only measures the
   * distance to the live edge *the client already knows about*, missing the
   * packaging and CDN delay ahead of it. Wall-clock anchors close that gap —
   * EXT-X-PROGRAM-DATE-TIME for HLS, availabilityStartTime for DASH.
   *
   * Both depend on the local clock being roughly correct, so the clock-
   * independent edge distance is reported alongside rather than replaced.
   */
  // Beyond ten minutes behind, a "latency" figure is far more likely to come
  // from a stale anchor, a wrong client clock, or a DVR seek than from real
  // delivery delay. Reporting Unavailable beats reporting a confident 16 hours.
  const MAX_PLAUSIBLE_LATENCY_SEC = 600;

  function deriveLiveLatency(video, hlsMedia, dash, live) {
    const edgeDistance = video.liveEdgeDistance;
    const unavailable = (reason) => ({ seconds: null, source: null, edgeDistance, clockDependent: false, reason });
    if (!live) return unavailable('not a live stream');

    const plausible = (seconds, limit) => Number.isFinite(seconds) && seconds > -5 && seconds <= limit;

    // HLS: (how stale the newest listed media is) + (how far behind we play).
    if (hlsMedia && hlsMedia.liveEdgeWallClockMs) {
      const behindNewestMedia = (Date.now() - hlsMedia.liveEdgeWallClockMs) / 1000;
      const seconds = behindNewestMedia + (edgeDistance || 0);
      if (plausible(seconds, MAX_PLAUSIBLE_LATENCY_SEC)) {
        return { seconds: Math.max(0, seconds), source: 'EXT-X-PROGRAM-DATE-TIME', edgeDistance, clockDependent: true, reason: null };
      }
    }

    // DASH: availabilityStartTime + presentation time = wall clock of the frame.
    if (dash && dash.availabilityStartTimeMs && Number.isFinite(video.currentTime)) {
      const seconds = (Date.now() - (dash.availabilityStartTimeMs + video.currentTime * 1000)) / 1000;
      // The DVR window is a hard upper bound: you cannot still be playing
      // content that has already aged out of it.
      const limit = dash.timeShiftBufferDepth ? Math.min(MAX_PLAUSIBLE_LATENCY_SEC, dash.timeShiftBufferDepth + 120) : MAX_PLAUSIBLE_LATENCY_SEC;
      if (plausible(seconds, limit)) {
        return { seconds: Math.max(0, seconds), source: 'DASH availabilityStartTime', edgeDistance, clockDependent: true, reason: null };
      }
    }

    const anchored = !!((hlsMedia && hlsMedia.liveEdgeWallClockMs) || (dash && dash.availabilityStartTimeMs));
    return unavailable(anchored ? 'wall-clock anchor implausible (stale manifest or client clock skew)' : 'no wall-clock anchor in the manifest');
  }

  /**
   * What the stream itself asks for, so the measured numbers can be judged
   * instead of just displayed.
   *
   * HOLD-BACK (or 3x target duration by convention) is the distance from the live
   * edge a player is meant to keep. PART-HOLD-BACK replaces it on a low-latency
   * stream, where the expectations are completely different: 11 s is a healthy
   * standard stream and a broken low-latency one.
   */
  function deriveLatencyTarget(hlsMedia, dash, live) {
    if (!live) return null;

    if (hlsMedia) {
      if (hlsMedia.partTarget || hlsMedia.partHoldBack) {
        // Low-latency HLS. PART-HOLD-BACK is required to be >= 3x PART-TARGET.
        const holdBack = hlsMedia.partHoldBack || hlsMedia.partTarget * 3;
        return {
          holdBack,
          lowLatency: true,
          source: hlsMedia.partHoldBack ? 'PART-HOLD-BACK' : 'PART-TARGET x 3',
          declared: !!hlsMedia.partHoldBack,
          canBlockReload: !!hlsMedia.canBlockReload,
        };
      }
      if (hlsMedia.holdBack) {
        return { holdBack: hlsMedia.holdBack, lowLatency: false, source: 'HOLD-BACK', declared: true, canBlockReload: !!hlsMedia.canBlockReload };
      }
      if (hlsMedia.targetDuration) {
        // The spec's default when the server states nothing.
        return { holdBack: hlsMedia.targetDuration * 3, lowLatency: false, source: 'TARGETDURATION x 3 (spec default)', declared: false, canBlockReload: false };
      }
    }

    if (dash) {
      if (dash.latencyTargetSec) {
        return { holdBack: dash.latencyTargetSec, lowLatency: dash.latencyTargetSec <= 6, source: 'DASH Latency@target', declared: true, canBlockReload: false, max: dash.latencyMaxSec || null };
      }
      if (dash.suggestedPresentationDelay) {
        return { holdBack: dash.suggestedPresentationDelay, lowLatency: dash.suggestedPresentationDelay <= 6, source: 'suggestedPresentationDelay', declared: true, canBlockReload: false };
      }
    }
    return null;
  }

  /** Newest live segment number, where the stream exposes one. */
  function deriveLiveSequence(hlsMedia) {
    if (hlsMedia && Number.isFinite(hlsMedia.lastSequence)) {
      return { value: hlsMedia.lastSequence, source: 'EXT-X-MEDIA-SEQUENCE' };
    }
    return null;
  }

  function deriveCodecs(page, video, stream) {
    const result = { video: null, videoName: null, videoProfile: null, audio: null, audioName: null, container: null, hdr: null };

    // Frames arriving over a MediaStream are described by nothing we can read,
    // and the page's manifests belong to some other element. Report nothing.
    if (video.srcObjectKind === 'MediaStream') return result;

    for (const sb of stream.sourceBuffers) {
      const parsed = metrics.parseMimeCodecs(sb.mimeType);
      if (parsed.video && !result.video) {
        result.video = parsed.video;
        result.container = parsed.container;
      }
      if (parsed.audio && !result.audio) result.audio = parsed.audio;
    }

    // No MSE (or codecs absent from the mime): try the manifest's active rung.
    if (!result.video) {
      const active = activeLadderEntry(page, video);
      if (active && active.codecs) {
        const parsed = metrics.parseMimeCodecs(`video/mp4; codecs="${active.codecs}"`);
        if (parsed.video) result.video = parsed.video;
        if (parsed.audio && !result.audio) result.audio = parsed.audio;
      }
    }

    result.videoName = metrics.describeVideoCodec(result.video);
    result.videoProfile = metrics.codecProfile(result.video);
    result.audioName = metrics.describeAudioCodec(result.audio);

    // Colour primaries, transfer, bit depth and range, where the codec string
    // carries them (VP9 and AV1 do; AVC and HEVC do not).
    result.color = metrics.describeColor(result.video);

    // Dynamic range, most trustworthy source first: explicit manifest
    // signalling, then the codec's transfer characteristics, then profile hints.
    const active = activeLadderEntry(page, video);
    const fromManifest = active ? metrics.dynamicRangeFromVideoRange(active.videoRange) : null;
    if (fromManifest && fromManifest !== 'SDR') result.hdr = fromManifest;
    else if (result.color && result.color.dynamicRange && result.color.dynamicRange !== 'SDR') result.hdr = result.color.dynamicRange;
    else result.hdr = metrics.hdrFromCodec(result.video);
    result.dynamicRange = result.hdr || fromManifest || (result.color && result.color.dynamicRange) || null;

    return result;
  }

  /** Normalise the HLS/DASH ladder and mark the rung in use (PRD §46). */
  function deriveLadder(page, video, codecs) {
    const entries = [];
    const hlsMaster = page.stream && page.stream.hlsMaster;
    const dash = page.stream && page.stream.dash;

    if (hlsMaster && hlsMaster.variants) {
      for (const variant of hlsMaster.variants) {
        entries.push({
          url: variant.url,
          bandwidth: variant.averageBandwidth || variant.bandwidth,
          peakBandwidth: variant.bandwidth,
          width: variant.width,
          height: variant.height,
          frameRate: variant.frameRate,
          codecs: variant.codecs,
          videoRange: variant.videoRange,
        });
      }
    } else if (dash && dash.representations) {
      for (const rep of dash.representations) {
        if (rep.type !== 'video') continue;
        entries.push({
          id: rep.id,
          bandwidth: rep.bandwidth,
          peakBandwidth: rep.bandwidth,
          width: rep.width,
          height: rep.height,
          frameRate: rep.frameRate,
          codecs: rep.codecs,
          videoRange: null,
        });
      }
    }

    for (const entry of entries) {
      entry.label = metrics.qualityLabel(entry.width, entry.height, entry.frameRate) || fmt.dims(entry.width, entry.height);
    }

    const active = activeLadderEntry(page, video, entries);
    for (const entry of entries) entry.active = active ? entry === active : false;

    // "Optimal" = the rung this player size actually warrants. Compared against
    // the physical pixel box, not the CSS box, so a 2× display is accounted for.
    const dpr = video.devicePixelRatio || 1;
    const physicalWidth = video.renderedWidth ? video.renderedWidth * dpr : null;
    const physicalHeight = video.renderedHeight ? video.renderedHeight * dpr : null;
    const optimal = metrics.optimalRung(entries, physicalWidth, physicalHeight);
    for (const entry of entries) entry.optimal = optimal ? entry === optimal : false;

    return {
      entries,
      activeMatch: active ? active.__match : null,
      source: hlsMaster ? 'HLS master playlist' : dash ? 'DASH MPD' : null,
      audioRenditions: (hlsMaster && hlsMaster.audioRenditions) || [],
      declaredBitrate: active ? active.bandwidth : null,
      optimal: optimal
        ? {
            label: metrics.qualityLabel(optimal.width, optimal.height, optimal.frameRate) || fmt.dims(optimal.width, optimal.height),
            width: optimal.width,
            height: optimal.height,
            bandwidth: optimal.bandwidth,
            // True when the rung in use is below what the viewport warrants.
            belowOptimal: !!(active && optimal && (active.height || 0) < (optimal.height || 0)),
          }
        : null,
      physicalWidth,
      physicalHeight,
      codecs,
    };
  }

  /**
   * Identify the active rung. For HLS the media playlist currently being
   * refreshed is definitive; otherwise fall back to matching the decoded
   * resolution, disambiguating same-resolution rungs by measured bitrate.
   */
  function activeLadderEntry(page, video, prebuilt) {
    // The ladder is a page-level fact, but a MediaStream element is not playing
    // from it, so no rung may be marked active.
    if (video.srcObjectKind === 'MediaStream') return null;
    const hlsMaster = page.stream && page.stream.hlsMaster;
    const dash = page.stream && page.stream.dash;
    let entries = prebuilt;
    if (!entries) {
      if (hlsMaster && hlsMaster.variants) entries = hlsMaster.variants;
      else if (dash && dash.representations) entries = dash.representations.filter((r) => r.type === 'video');
      else return null;
    }
    if (!entries.length) return null;

    const activeUrl = page.stream && page.stream.activeVariantUrl;
    if (activeUrl) {
      const match = entries.find((e) => e.url && e.url === activeUrl);
      if (match) {
        match.__match = 'media playlist URL';
        return match;
      }
    }

    if (!video.videoWidth || !video.videoHeight) return null;
    const sameSize = entries.filter((e) => e.width === video.videoWidth && e.height === video.videoHeight);
    const candidates = sameSize.length ? sameSize : entries.filter((e) => e.height === video.videoHeight);
    if (!candidates.length) return null;

    if (candidates.length === 1) {
      candidates[0].__match = 'resolution';
      return candidates[0];
    }
    const measured = video.measuredVideoBitrate;
    if (measured) {
      let best = candidates[0];
      let bestDelta = Infinity;
      for (const candidate of candidates) {
        const delta = Math.abs((candidate.bandwidth || 0) - measured);
        if (delta < bestDelta) {
          bestDelta = delta;
          best = candidate;
        }
      }
      best.__match = 'resolution + measured bitrate';
      return best;
    }
    candidates[0].__match = 'resolution';
    return candidates[0];
  }

  function deriveNetwork(requests, stream) {
    const segments = requests.filter((r) => metrics.isSegment(r.kind));
    const manifests = requests.filter((r) => metrics.isManifest(r.kind));
    const throughput = metrics.estimateThroughput(requests);
    const segmentEstimate = metrics.estimateSegmentBitrate(requests, stream.segmentDuration);
    const lastSegment = segments.length ? segments[segments.length - 1] : null;

    // The delivery host is whichever host the most recent segments came from.
    let host = null;
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i].host) {
        host = segments[i].host;
        break;
      }
    }
    const swCdn = state.net.cdn && (!host || state.net.cdn.host === host) ? state.net.cdn : null;
    const fallback = host ? metrics.identifyCdn(host, null) : { provider: null, evidence: null };

    const inFlight = state.net.inFlight || { count: 0, bytes: 0, unknownSizes: 0 };

    return {
      requestCount: requests.length,
      segmentCount: segments.length,
      manifestCount: manifests.length,
      inFlightCount: inFlight.count,
      inFlightBytes: inFlight.bytes,
      inFlightUnknownSizes: inFlight.unknownSizes,
      throughputBps: throughput ? throughput.bps : null,
      throughputSamples: throughput ? throughput.samples : 0,
      segmentBitrateBps: segmentEstimate ? segmentEstimate.bps : null,
      lastSegment: lastSegment
        ? {
            url: lastSegment.url,
            bytes: lastSegment.bytes || null,
            durationMs: lastSegment.durationMs || null,
            ttfbMs: lastSegment.ttfbMs != null ? lastSegment.ttfbMs : null,
            status: lastSegment.status || null,
            fromCache: !!lastSegment.fromCache,
          }
        : null,
      host,
      cdnProvider: (swCdn && swCdn.provider) || fallback.provider,
      cdnEvidence: (swCdn && swCdn.evidence) || fallback.evidence,
      recent: requests.slice(-25).reverse(),
    };
  }

  /**
   * The URLs the media is actually being fetched from, so a stream can be opened
   * in an external player (VLC, mpv, ffplay) for a second opinion.
   *
   * Only URLs the page itself requested are listed — nothing is constructed or
   * guessed. `blob:` URLs are excluded on purpose: they are handles to an
   * in-memory MediaSource and mean nothing outside this tab.
   */
  function deriveStreamUrls(video, stream, network, ladder, drm) {
    const list = [];
    const seen = new Set();
    const push = (label, url, note) => {
      if (!url || /^blob:/i.test(url) || seen.has(url)) return;
      seen.add(url);
      list.push({ label, url, note: note || null });
    };

    // Order matters: the first entry is what an external player wants.
    push('Manifest', stream.manifestUrl, stream.protocol === 'MPEG-DASH' ? 'MPD' : 'master playlist');
    if (stream.mediaPlaylistUrl !== stream.manifestUrl) push('Media playlist', stream.mediaPlaylistUrl, 'active rendition');
    if (!video.usesBlobUrl && video.srcObjectKind !== 'MediaStream') push('Source', video.currentSrc, 'progressive file');
    const active = ladder.entries.find((e) => e.active);
    if (active) push(`Rung ${active.label}`, active.url, 'playing now');
    if (network.lastSegment) push('Newest segment', network.lastSegment.url, 'single segment');

    const primary = list[0] || null;

    // Whether the URL will actually play elsewhere turns on the kind of
    // encryption, so the two cases are distinguished rather than lumped together:
    // a real key system needs a licence server, while plain AES-128 HLS carries
    // its key URI in the playlist and external players can usually fetch it.
    // The `encrypted` event is not sufficient on its own — a manifest can declare
    // Widevine long before that event fires.
    const keySystems = drm.manifestSystems || [];
    const realDrm = !!(drm.encrypted || drm.keySystemName || keySystems.some((s) => !/AES-128/i.test(s)));
    const aesOnly = !realDrm && keySystems.some((s) => /AES-128/i.test(s));

    return {
      list,
      primary: primary ? primary.url : null,
      primaryLabel: primary ? primary.label : null,
      drmProtected: realDrm,
      encryptionNote: realDrm
        ? 'DRM — needs a licence'
        : aesOnly
          ? 'AES-128 — key from playlist'
          : null,
      pageUrl: location.href,
    };
  }

  const KEY_SYSTEM_NAMES = {
    'com.widevine.alpha': 'Widevine',
    'com.widevine.alpha.experiment': 'Widevine (experimental)',
    'com.microsoft.playready': 'PlayReady',
    'com.microsoft.playready.recommendation': 'PlayReady',
    'com.microsoft.playready.hardware': 'PlayReady (hardware)',
    'com.apple.fps': 'FairPlay',
    'com.apple.fps.1_0': 'FairPlay',
    'com.apple.streamingkeydelivery': 'FairPlay',
    'org.w3.clearkey': 'Clear Key',
  };

  const friendlyKeySystem = (keySystem) => {
    if (!keySystem) return null;
    if (KEY_SYSTEM_NAMES[keySystem]) return KEY_SYSTEM_NAMES[keySystem];
    for (const [id, name] of Object.entries(KEY_SYSTEM_NAMES)) {
      if (keySystem.startsWith(id)) return name;
    }
    return keySystem;
  };

  function deriveDrm(page, video) {
    const drm = page.drm || {};
    const manifestSystems = (drm.fromManifest || []).map(friendlyKeySystem).filter(Boolean);
    const active = friendlyKeySystem(drm.keySystem);
    const encrypted = !!drm.encrypted || video.encryptedInitDataTypes.length > 0;

    let summary;
    if (active) summary = active;
    else if (encrypted && manifestSystems.length) summary = `${manifestSystems[0]} (from manifest)`;
    else if (encrypted) summary = 'Encrypted (key system unknown)';
    else if (manifestSystems.length) summary = `${manifestSystems.join(', ')} (declared, not yet active)`;
    else summary = 'None detected';

    return {
      summary,
      encrypted,
      keySystem: drm.keySystem || null,
      keySystemName: active,
      requested: (drm.requested || []).map(friendlyKeySystem),
      manifestSystems,
      videoRobustness: drm.videoRobustness || null,
      keys: drm.keys || {},
      licences: (page.licenseRequests || []).slice(-3),
      audioRobustness: drm.audioRobustness || null,
      sessionTypes: drm.sessionTypes || null,
      initDataTypes: video.encryptedInitDataTypes,
    };
  }

  function deriveAudio(page, ladder, codecs, video, element) {
    const dash = page.stream && page.stream.dash;
    let channels = null;
    let sampleRate = null;

    if (dash && dash.representations) {
      const audioRep = dash.representations.find((r) => r.type === 'audio');
      if (audioRep) {
        channels = audioRep.audioChannels;
        sampleRate = audioRep.audioSamplingRate;
      }
    }
    if (channels == null && ladder.audioRenditions.length) {
      const rendition = ladder.audioRenditions.find((r) => r.default) || ladder.audioRenditions[0];
      // HLS CHANNELS is "2" or "6/JOC"; only the count is reliable.
      if (rendition && rendition.channels) {
        const count = parseInt(String(rendition.channels).split('/')[0], 10);
        if (Number.isFinite(count)) channels = count;
      }
    }

    // Sample rate is only ever declared by the manifest; Chrome exposes no
    // per-element audio parameters without tapping the audio graph, which this
    // extension deliberately does not do.
    return {
      codec: codecs.audio,
      codecName: codecs.audioName,
      channels,
      sampleRate,
      measuredBitrate: video.measuredAudioBitrate,
      muted: element.muted,
      volume: element.volume,
    };
  }

  // ===========================================================================
  // View model — shared by the overlay, Copy Stats and the popup
  // ===========================================================================

  function buildView(snapshot) {
    const { video, stream, codecs, ladder, network, drm, audio, quality } = snapshot;
    // Tolerate a snapshot without this block rather than throwing: a renderer
    // crash would take every metric down with it, which is the worst outcome for
    // a diagnostics tool.
    const streamUrls = snapshot.streamUrls || { list: [], primary: null, primaryLabel: null, drmProtected: false, encryptionNote: null };
    const cmcd = snapshot.cmcd || { seen: false, reason: 'unavailable', session: {}, player: {}, comparison: [], starvations: 0, startups: 0, modes: [] };
    const manifestHealth = snapshot.manifestHealth || { seen: false, reason: 'unavailable', issues: [], stale: null };
    const startup = snapshot.startup || { totalMs: null, stages: [], unavailableReason: 'unavailable', licenceMs: null, accountedMs: 0 };
    const U = fmt.UNAVAILABLE;

    const stateTone =
      video.state === 'Playing' ? 'good' : video.state === 'Buffering' || video.state === 'Seeking' ? 'warn' : video.state === 'Error' ? 'bad' : 'dim';

    const bufferTone = video.bufferAhead == null ? 'dim' : video.bufferAhead < 1 ? 'bad' : video.bufferAhead < 4 ? 'warn' : 'good';

    const dropTone = video.dropRate == null ? 'dim' : video.dropRate > 0.005 ? 'bad' : video.dropRate > 0.0005 ? 'warn' : 'good';

    const heroTone = video.state === 'Error' ? 'bad' : video.state === 'Buffering' ? 'warn' : 'accent';
    const heroMeta = [video.state, quality.tier ? quality.tier.friendly : null].filter(Boolean).join('\n');

    const sections = [];

    // ---- ALERTS (first, and only when something is firing: an empty box that
    // says "all clear" trains people to stop looking at it)
    const alerts = snapshot.alerts || { enabled: false, active: [], worst: null, log: [] };
    if (alerts.active.length) {
      sections.push({
        id: 'alerts',
        title: 'ALERTS',
        rows: alerts.active.map((alert) => ({
          key: alert.id,
          label: alert.label,
          // The duration only earns its space once there is one to report.
          value: alert.sinceMs >= 2000
            ? `${alert.detail} · for ${fmt.clock(alert.sinceMs / 1000)}`
            : alert.detail,
          tone: alert.severity,
          title: `Firing for ${Math.round(alert.sinceMs / 1000)}s.`,
        })),
      });
    }

    // ---- VIDEO
    sections.push({
      id: 'video',
      title: 'VIDEO',
      rows: [
        { key: 'resolution', label: 'Resolution', value: fmt.dims(video.videoWidth, video.videoHeight), tone: video.videoWidth ? '' : 'dim' },
        { key: 'rendered', label: 'Rendered Size', value: fmt.dims(video.renderedWidth, video.renderedHeight) },
        {
          key: 'devicePixels',
          label: 'Display Pixels',
          value:
            video.renderedWidth && video.devicePixelRatio
              ? `${fmt.dims(video.renderedWidth * video.devicePixelRatio, video.renderedHeight * video.devicePixelRatio)} @${video.devicePixelRatio}×`
              : U,
          tone: 'dim',
        },
        {
          key: 'scaling',
          label: 'Scaling',
          value: describeScaling(video),
          tone: scalingTone(video),
          title: 'Decoded resolution compared with the physical pixels it is drawn into',
        },
        {
          key: 'fps',
          label: 'FPS',
          value: video.fps == null ? U : fmt.fixed(video.fps, 2),
          tone: video.fps == null ? 'dim' : '',
          title: video.fpsMethod ? `measured via ${video.fpsMethod}` : undefined,
        },
        {
          key: 'presented',
          label: 'Presented / sec',
          value: video.presentedPerSecond == null ? U : fmt.fixed(video.presentedPerSecond, 2),
          tone: presentedTone(video),
          title: 'Frames actually put on screen per second of wall clock',
        },
        {
          key: 'optimal',
          label: 'Optimal Res',
          value: ladder.optimal ? ladder.optimal.label : U,
          tone: !ladder.optimal ? 'dim' : ladder.optimal.belowOptimal ? 'warn' : 'good',
          title: ladder.optimal
            ? `best rung for this player size (${Math.round(ladder.physicalWidth)}×${Math.round(ladder.physicalHeight)} physical pixels)`
            : 'needs a parsed manifest to know the available rungs',
        },
        { key: 'codec', label: 'Codec', value: codecs.videoName || (codecs.video ? codecs.video : 'Unknown'), tone: codecs.videoName ? '' : 'dim' },
        { key: 'codecString', label: 'Codec String', value: codecs.video || U, tone: 'dim' },
        { key: 'profile', label: 'Profile', value: codecs.videoProfile || U, tone: 'dim' },
        {
          key: 'hdr',
          label: 'Dynamic Range',
          value: codecs.dynamicRange || (codecs.video ? 'Unknown' : U),
          tone: codecs.hdr && codecs.hdr !== 'SDR' ? 'accent' : 'dim',
          title: codecs.color ? `from ${codecs.color.source}` : undefined,
        },
        {
          key: 'bitDepth',
          label: 'Bit Depth',
          value: codecs.color && codecs.color.bitDepth ? `${codecs.color.bitDepth}-bit` : U,
          tone: codecs.color && codecs.color.bitDepth >= 10 ? 'accent' : 'dim',
        },
        { key: 'primaries', label: 'Colour Primaries', value: (codecs.color && codecs.color.primaries) || U, tone: 'dim' },
        { key: 'transfer', label: 'Transfer', value: (codecs.color && codecs.color.transfer) || U, tone: 'dim' },
        { key: 'chroma', label: 'Chroma', value: (codecs.color && codecs.color.chroma) || U, tone: 'dim' },
        { key: 'range', label: 'Colour Range', value: (codecs.color && codecs.color.range) || U, tone: 'dim' },
      ],
    });

    // ---- PLAYBACK
    sections.push({
      id: 'playback',
      title: 'PLAYBACK',
      rows: [
        { key: 'state', label: 'State', value: video.state, tone: stateTone },
        { key: 'rate', label: 'Playback Rate', value: `${fmt.fixed(video.playbackRate, video.playbackRate % 1 === 0 ? 1 : 2)}×`, tone: video.playbackRate === 1 ? '' : 'warn' },
        { key: 'position', label: 'Current Time', value: fmt.clock(video.currentTime) },
        { key: 'duration', label: 'Duration', value: video.live ? 'LIVE' : fmt.clock(video.duration), tone: video.live ? 'accent' : '' },
        ...(video.live
          ? [
              {
                key: 'liveLatency',
                label: 'Live Latency',
                value: stream.latency && stream.latency.seconds != null ? fmt.secs(stream.latency.seconds, 2) : U,
                tone: latencyTone(stream.latency && stream.latency.seconds, !!(stream.latencyTarget && stream.latencyTarget.lowLatency)),
                title:
                  stream.latency && stream.latency.source
                    ? `true end-to-end latency via ${stream.latency.source} — depends on this machine's clock being correct`
                    : `unavailable: ${(stream.latency && stream.latency.reason) || 'no wall-clock anchor'}`,
              },
              {
                key: 'liveEdge',
                label: 'Behind Live Edge',
                value: (() => {
                  if (video.liveEdgeDistance == null) return U;
                  const verdict = holdBackVerdict(video.liveEdgeDistance, stream.latencyTarget);
                  return verdict ? `${fmt.secs(video.liveEdgeDistance, 1)} · ${verdict.text}` : fmt.secs(video.liveEdgeDistance, 1);
                })(),
                tone: (() => {
                  const verdict = holdBackVerdict(video.liveEdgeDistance, stream.latencyTarget);
                  return verdict ? verdict.tone : 'dim';
                })(),
                title: 'Distance from the newest media the player knows about — clock-independent, and always less than true latency. Judged against the stream\u2019s declared hold-back where it states one.',
              },
              ...(stream.latencyTarget
                ? [{
                    key: 'latencyTarget',
                    label: 'Target Hold-Back',
                    value: `${fmt.secs(stream.latencyTarget.holdBack, 1)}${stream.latencyTarget.lowLatency ? ' · LL' : ''}`,
                    tone: stream.latencyTarget.declared ? 'dim' : 'dim',
                    title: `${stream.latencyTarget.declared ? 'Declared by the stream' : 'Not declared; the spec default'} via ${stream.latencyTarget.source}.${stream.latencyTarget.lowLatency ? ' This is a low-latency stream, so the expectation is far tighter than a standard one.' : ''}`,
                  }]
                : []),
              ...(stream.liveSequence
                ? [{
                    key: 'liveSeq',
                    label: 'Segment Sequence',
                    value: fmt.int(stream.liveSequence.value),
                    tone: 'dim',
                    title: `from ${stream.liveSequence.source}`,
                  }]
                : []),
            ]
          : []),
        { key: 'readyState', label: 'Ready State', value: `${video.readyState} · ${video.readyStateName}`, tone: video.readyState >= 3 ? '' : 'warn' },
        { key: 'networkState', label: 'Network State', value: `${video.networkState} · ${video.networkStateName}`, tone: 'dim' },
        ...(video.pictureInPicture ? [{ key: 'pip', label: 'Picture in Picture', value: 'Yes', tone: 'accent' }] : []),
        ...(video.error ? [{ key: 'error', label: 'Error', value: `${video.error.name}${video.error.message ? ` — ${video.error.message}` : ''}`, tone: 'bad' }] : []),
      ],
    });

    // ---- FRAMES
    sections.push({
      id: 'frames',
      title: 'FRAMES',
      rows: [
        { key: 'decoded', label: 'Decoded', value: fmt.int(video.totalFrames) },
        { key: 'dropped', label: 'Dropped', value: fmt.int(video.droppedFrames), tone: video.droppedFrames ? dropTone : '' },
        { key: 'dropRate', label: 'Drop Rate', value: video.dropRate == null ? U : fmt.percent(video.dropRate), tone: dropTone },
        {
          key: 'recentDrop',
          label: 'Drop Rate (10s)',
          value: video.recentDropRate == null ? U : fmt.percent(video.recentDropRate),
          tone: video.recentDropRate == null ? 'dim' : video.recentDropRate > 0.005 ? 'bad' : video.recentDropRate > 0.0005 ? 'warn' : 'good',
        },
        { key: 'corrupted', label: 'Corrupted', value: fmt.int(video.corruptedFrames), tone: video.corruptedFrames ? 'bad' : 'dim' },
      ],
    });

    // ---- BUFFER
    sections.push({
      id: 'buffer',
      title: 'BUFFER',
      rows: [
        { key: 'ahead', label: 'Buffered Ahead', value: video.bufferAhead == null ? U : fmt.secs(video.bufferAhead), tone: bufferTone },
        { key: 'behind', label: 'Buffered Behind', value: video.bufferBehind == null ? U : fmt.secs(video.bufferBehind), tone: 'dim' },
        { key: 'ranges', label: 'Buffered Ranges', value: String(video.bufferedRanges.length) },
        {
          key: 'rangeDetail',
          label: 'Current Range',
          value: currentRangeText(video),
          tone: 'dim',
        },
      ],
    });

    // ---- STREAM
    sections.push({
      id: 'stream',
      title: 'STREAM',
      rows: [
        { key: 'protocol', label: 'Type', value: stream.protocol || 'Unknown', tone: stream.protocol ? 'accent' : 'dim' },
        { key: 'mse', label: 'MSE', value: fmt.yesNo(stream.mse) },
        { key: 'player', label: 'Player', value: snapshot.players.length ? snapshot.players.join(', ') : U, tone: snapshot.players.length ? '' : 'dim' },
        { key: 'container', label: 'Container', value: codecs.container || U, tone: 'dim' },
        { key: 'live', label: 'Live', value: fmt.yesNo(stream.live) },
        { key: 'segDuration', label: 'Segment Duration', value: stream.segmentDuration == null ? U : fmt.secs(stream.segmentDuration, 1) },
        ...(stream.partTarget ? [{ key: 'partTarget', label: 'LL-HLS Part', value: fmt.secs(stream.partTarget, 2), tone: 'accent' }] : []),
        {
          key: 'bitrate',
          label: 'Video Bitrate',
          value: bitrateText(video, stream),
          tone: video.measuredVideoBitrate || stream.appendBitrate ? '' : 'dim',
          title: 'Measured from decoded bytes over media time',
        },
        {
          key: 'declared',
          label: 'Declared Bitrate',
          value: ladder.declaredBitrate ? fmt.bitrate(ladder.declaredBitrate) : U,
          tone: ladder.declaredBitrate ? 'dim' : 'dim',
          title: ladder.activeMatch ? `active rung matched by ${ladder.activeMatch}` : undefined,
        },
        { key: 'drmShort', label: 'DRM', value: drm.summary, tone: drm.encrypted ? 'accent' : 'dim' },
      ],
    });

    // ---- NETWORK
    sections.push({
      id: 'network',
      title: 'NETWORK',
      rows: [
        {
          key: 'throughput',
          label: 'Est. Throughput',
          value: network.throughputBps ? fmt.bitrate(network.throughputBps, true) : U,
          tone: network.throughputBps ? '' : 'dim',
          title: network.throughputSamples ? `rolling average of ${network.throughputSamples} segment download(s)` : 'needs segment size and duration',
        },
        {
          key: 'activity',
          label: 'Network Activity',
          value: networkActivityText(network),
          tone: network.inFlightCount ? 'accent' : 'dim',
          title: 'Media requests started but not yet finished, and the bytes they announced',
        },
        { key: 'requests', label: 'Media Requests', value: fmt.int(network.requestCount) },
        { key: 'segments', label: 'Segments', value: fmt.int(network.segmentCount) },
        { key: 'manifests', label: 'Manifest Fetches', value: fmt.int(network.manifestCount) },
        { key: 'cdn', label: 'CDN Provider', value: network.cdnProvider || U, tone: network.cdnProvider ? 'accent' : 'dim', title: network.cdnEvidence ? `identified from ${network.cdnEvidence}` : undefined },
        { key: 'host', label: 'CDN Host', value: network.host || U, tone: 'dim', title: network.host || undefined },
        {
          key: 'lastSegSize',
          label: 'Last Segment',
          value: network.lastSegment ? fmt.bytes(network.lastSegment.bytes) : U,
          tone: 'dim',
          title: network.lastSegment ? network.lastSegment.url : undefined,
        },
        {
          key: 'lastSegTime',
          label: 'Download Time',
          value: network.lastSegment && network.lastSegment.durationMs ? fmt.ms(network.lastSegment.durationMs) : U,
          tone: 'dim',
        },
        {
          key: 'segBitrate',
          label: 'Segment Bitrate',
          value: network.segmentBitrateBps ? fmt.bitrate(network.segmentBitrateBps, true) : U,
          tone: 'dim',
          title: 'Average segment size over segment duration',
        },
      ],
    });

    // ---- STREAM URLS (open the stream in an external player)
    sections.push({
      id: 'urls',
      title: 'STREAM URLS',
      count: streamUrls.list.length || null,
      rows: streamUrls.list.length
        ? [
            ...streamUrls.list.map((entry, index) => ({
              key: `url${index}`,
              label: entry.label,
              value: fmt.shortUrl(entry.url, 26),
              tone: index === 0 ? 'accent' : 'dim',
              // Click-to-copy: the full URL, not the shortened display form.
              copy: entry.url,
              title: `${entry.note ? `${entry.note} — ` : ''}click to copy\n${entry.url}`,
            })),
            ...(streamUrls.encryptionNote
              ? [{
                  key: 'urlDrm',
                  label: 'Encryption',
                  value: streamUrls.encryptionNote,
                  tone: streamUrls.drmProtected ? 'warn' : 'dim',
                  title: streamUrls.drmProtected
                    ? 'A key system is in use. The URL opens in an external player, but the media cannot be decrypted without a licence — which Spyglass does not obtain or provide.'
                    : 'Plain AES-128: the key URI is in the playlist, so an external player can usually fetch it and play the stream.',
                }]
              : []),
          ]
        : [{
            key: 'urlNone',
            label: 'Stream URL',
            value: U,
            tone: 'dim',
            title: video.usesBlobUrl
              ? 'The element plays from a blob: URL, which is a handle to an in-memory MediaSource and means nothing outside this tab. No manifest request has been observed yet.'
              : 'No manifest or media file request observed yet.',
          }],
    });

    // ---- HISTORY (sparklines — a single number cannot show a transient dip)
    const historyWindowSec = Math.round((snapshot.history.buffer.length * state.settings.updateMs) / 1000);
    sections.push({
      id: 'history',
      title: 'HISTORY',
      count: historyWindowSec ? `${historyWindowSec}s` : null,
      charts: [
        {
          key: 'throughput',
          label: 'Throughput',
          values: snapshot.history.throughput,
          value: network.throughputBps ? fmt.bitrate(network.throughputBps, true) : U,
          tone: 'accent',
        },
        {
          key: 'bitrate',
          label: 'Bitrate',
          values: snapshot.history.bitrate,
          value: bitrateText(video, stream),
          tone: 'good',
        },
        {
          key: 'buffer',
          label: 'Buffer',
          values: snapshot.history.buffer,
          value: video.bufferAhead == null ? U : fmt.secs(video.bufferAhead),
          tone: bufferTone === 'bad' ? 'bad' : bufferTone === 'warn' ? 'warn' : 'good',
        },
        {
          key: 'activity',
          label: 'Activity',
          values: snapshot.history.inFlight,
          value: network.inFlightBytes ? fmt.bytes(network.inFlightBytes) : '0 B',
          tone: 'warn',
        },
      ],
    });

    // ---- QOE
    sections.push({
      id: 'qoe',
      extra: null,
      title: 'QOE',
      rows: [
        {
          key: 'startup',
          label: 'Startup Time',
          value: video.startupMs == null ? U : fmt.ms(video.startupMs),
          tone: video.startupMs == null ? 'dim' : video.startupMs > 4000 ? 'warn' : 'good',
          title: video.startupUnavailableReason || 'load start to first rendered frame',
        },
        ...startup.stages.map((stage) => ({
          key: `startup:${stage.label}`,
          label: `  ${stage.label}`,
          value: fmt.ms(stage.ms),
          tone: 'dim',
          title: stage.title,
        })),
        ...(startup.licenceMs != null && !startup.stages.some((s2) => s2.label === 'Licence round trip')
          ? [{ key: 'licence', label: '  Licence round trip', value: fmt.ms(startup.licenceMs), tone: startup.licenceMs > 1500 ? 'warn' : 'dim',
              title: 'Time to acquire the DRM licence. Only the timing is read — never the request or the licence itself.' }]
          : []),
        { key: 'rebuffers', label: 'Rebuffers', value: String(video.rebufferCount), tone: video.rebufferCount ? 'warn' : 'good' },
        { key: 'rebufferTotal', label: 'Total Rebuffer', value: video.rebufferTotalMs ? fmt.ms(video.rebufferTotalMs) : '0 ms', tone: video.rebufferTotalMs ? 'warn' : 'good' },
        { key: 'rebufferLast', label: 'Last Rebuffer', value: video.rebufferLastMs == null ? '—' : fmt.ms(video.rebufferLastMs), tone: 'dim' },
        {
          key: 'session',
          label: 'Session Recorded',
          value: snapshot.session.samples
            ? `${fmt.clock(snapshot.session.durationSec)} · ${fmt.int(snapshot.session.samples)} sample${snapshot.session.samples === 1 ? '' : 's'}`
            : U,
          tone: 'dim',
          title: 'One row per second for the whole session. Export the timeline as CSV to keep it.'
            + (snapshot.session.truncated ? ` ${snapshot.session.truncated} of the oldest rows have been dropped.` : ''),
        },
      ],
    });

    // ---- AUDIO
    sections.push({
      id: 'audio',
      title: 'AUDIO',
      rows: [
        { key: 'acodec', label: 'Codec', value: audio.codecName || audio.codec || U, tone: audio.codecName ? '' : 'dim' },
        { key: 'achannels', label: 'Channels', value: audio.channels == null ? U : String(audio.channels), tone: audio.channels == null ? 'dim' : '' },
        { key: 'asample', label: 'Sample Rate', value: audio.sampleRate == null ? U : `${(audio.sampleRate / 1000).toFixed(1)} kHz`, tone: audio.sampleRate == null ? 'dim' : '' },
        { key: 'abitrate', label: 'Bitrate', value: audio.measuredBitrate ? fmt.bitrate(audio.measuredBitrate, true) : U, tone: audio.measuredBitrate ? '' : 'dim' },
        { key: 'amuted', label: 'Muted', value: fmt.yesNo(audio.muted), tone: audio.muted ? 'warn' : '' },
        { key: 'avolume', label: 'Volume', value: `${Math.round(audio.volume * 100)}%`, tone: 'dim' },
      ],
    });

    // ---- TRACKS (captions fail silently more often than video does)
    sections.push({
      id: 'tracks',
      title: 'TRACKS',
      rows: [
        (() => {
          const r = captionRow(video.tracks);
          return { key: 'captions', label: 'Captions', value: r.value, tone: r.tone, title: r.title };
        })(),
        {
          key: 'textCount',
          label: 'Text Tracks',
          value: video.tracks ? String(video.tracks.text.length) : U,
          tone: 'dim',
          title: video.tracks && video.tracks.text.length
            ? video.tracks.text.map((t) => `${t.mode}: ${t.label || t.language || t.kind}`).join('\n')
            : undefined,
        },
        {
          key: 'audioTracks',
          label: 'Audio Tracks',
          value: !video.tracks ? U : video.tracks.audioSupported ? String(video.tracks.audio.length) : U,
          tone: 'dim',
          title: video.tracks && !video.tracks.audioSupported
            ? 'Chrome does not expose audioTracks by default, so the count is unavailable rather than zero. Track layout still comes from the manifest.'
            : undefined,
        },
      ],
    });

    // ---- MANIFEST HEALTH (only for live: a VOD playlist is not supposed to move)
    if (manifestHealth.seen && manifestHealth.live) {
      sections.push({
        id: 'manifest',
        title: 'MANIFEST HEALTH',
        count: manifestHealth.issues.length || null,
        rows: [
          {
            key: 'advance',
            label: 'Last Advance',
            value: `${fmt.secs(manifestHealth.lastAdvanceSecondsAgo, 1)} ago`,
            tone: manifestHealth.stale ? 'bad' : 'good',
            title: manifestHealth.stale
              ? 'The live window has stopped moving. The player is not at fault — upstream has stopped publishing.'
              : 'How long since the live window last moved forward. On a healthy stream this stays under one segment duration.',
          },
          {
            key: 'refreshRate',
            label: 'Refresh Interval',
            value: manifestHealth.medianIntervalSec == null ? U : fmt.secs(manifestHealth.medianIntervalSec, 1),
            tone: 'dim',
            title: `Median interval across ${manifestHealth.refreshes} observed refreshes${manifestHealth.targetDuration ? `, against a ${fmt.fixed(manifestHealth.targetDuration, 0)}s target duration` : ''}.`,
          },
          ...(manifestHealth.windowSeconds != null
            ? [{ key: 'window', label: 'Live Window', value: `${fmt.secs(manifestHealth.windowSeconds, 0)} · ${manifestHealth.segmentCount} segments`, tone: 'dim',
                 title: 'How much media the playlist lists. This is the room the player has to seek back into.' }]
            : []),
          { key: 'gaps', label: 'Sequence Gaps', value: String(manifestHealth.gaps), tone: manifestHealth.gaps ? 'bad' : 'good',
            title: 'Segments that rolled out of the live window before the player fetched them. Any non-zero value is a delivery problem.' },
          { key: 'disc', label: 'Discontinuities', value: String(manifestHealth.discontinuities), tone: manifestHealth.discontinuities ? 'warn' : 'good',
            title: 'Upstream timeline breaks seen since Spyglass started watching — an ad insertion, an encoder restart, or a source switch.' },
          ...manifestHealth.issues.filter((issue) => issue.id !== 'stale' && issue.id !== 'gap').map((issue) => ({
            key: `issue:${issue.id}`,
            label: '  Issue',
            value: issue.text,
            tone: issue.severity,
          })),
        ],
      });
    }

    // ---- PLAYER (CMCD) — the only block here that is not our own measurement
    sections.push({
      id: 'player',
      title: 'PLAYER (CMCD)',
      rows: cmcd.seen
        ? [
            {
              key: 'sid',
              label: 'Session ID',
              value: cmcd.session.sessionId || U,
              tone: cmcd.session.sessionId ? 'accent' : 'dim',
              copy: cmcd.session.sessionId || undefined,
              title: 'The player\u2019s own session identifier. Give this to whoever runs the CDN and they can find this exact session in their logs.',
            },
            ...(cmcd.session.contentId
              ? [{ key: 'cid', label: 'Content ID', value: cmcd.session.contentId, tone: 'dim', copy: cmcd.session.contentId }]
              : []),
            ...cmcd.comparison.map((row) => ({
              key: `cmp:${row.label}`,
              label: row.label,
              value: `${row.player} vs ${row.measured}${row.note ? ` · ${row.note}` : ''}`,
              tone: row.tone,
              title: `The player reports ${row.player}; Spyglass measures ${row.measured}. Where these disagree by more than measurement skew, the player\u2019s own estimate is the thing to doubt.`,
            })),
            ...(cmcd.player.topBitrateBps
              ? [{ key: 'tb', label: 'Player Top Rung', value: fmt.bitrate(cmcd.player.topBitrateBps, true), tone: 'dim',
                   title: 'The highest bitrate the player would consider. If this is below the ladder\u2019s top rung, the player has been capped.' }]
              : []),
            ...(cmcd.player.requestedMaxBps
              ? [{ key: 'rtp', label: 'Requested Max', value: fmt.bitrate(cmcd.player.requestedMaxBps, true), tone: 'dim',
                   title: 'The throughput the player asked the CDN to be able to sustain.' }]
              : []),
            { key: 'starvation', label: 'Starvations', value: String(cmcd.starvations),
              tone: cmcd.starvations ? 'warn' : 'good',
              title: 'Requests the player itself flagged as following a buffer starvation. This is the player admitting it ran dry.' },
            { key: 'mode', label: 'Reported Via', value: cmcd.modes.join(', ') || U, tone: 'dim',
              title: 'How the player sends CMCD: a query argument, request headers, or both.' },
          ]
        : [{ key: 'none', label: 'CMCD', value: U, tone: 'dim', title: cmcd.reason }],
    });

    // ---- DRM
    sections.push({
      id: 'drm',
      title: 'DRM',
      rows: [
        { key: 'dstatus', label: 'Encrypted', value: fmt.yesNo(drm.encrypted), tone: drm.encrypted ? 'accent' : 'dim' },
        { key: 'dkey', label: 'Key System', value: drm.keySystemName || U, tone: drm.keySystemName ? 'accent' : 'dim', title: drm.keySystem || undefined },
        { key: 'dvrob', label: 'Video Robustness', value: drm.videoRobustness || U, tone: 'dim' },
        { key: 'darob', label: 'Audio Robustness', value: drm.audioRobustness || U, tone: 'dim' },
        { key: 'dsession', label: 'Session Types', value: drm.sessionTypes ? drm.sessionTypes.join(', ') : U, tone: 'dim' },
        { key: 'dinit', label: 'Init Data Types', value: drm.initDataTypes.length ? drm.initDataTypes.join(', ') : U, tone: 'dim' },
        { key: 'dmanifest', label: 'In Manifest', value: drm.manifestSystems.length ? drm.manifestSystems.join(', ') : U, tone: 'dim' },
        ...Object.entries(drm.keys).map(([id, status]) => ({
          key: `kid:${id}`, label: 'Key ID', value: `${id.slice(0, 8)}… · ${status}`,
          tone: status === 'usable' ? 'good' : 'warn', copy: id, title: `${id}\nClick to copy the key ID`,
        })),
        ...drm.licences.map((l, i) => ({
          key: `licence${i}`, label: 'Licence request',
          value: `${l.status || 'no response'} · ${fmt.ms(l.durationMs)}`,
          tone: l.status >= 200 && l.status < 300 ? 'good' : 'bad', title: l.url,
        })),
        { key: 'drequested', label: 'Requested', value: drm.requested.length ? drm.requested.join(', ') : U, tone: 'dim' },
      ],
    });

    // ---- ABR ladder
    sections.push({
      id: 'ladder',
      title: 'AVAILABLE QUALITIES',
      count: ladder.entries.length || null,
      emptyText: ladder.source ? 'no video renditions parsed' : 'no manifest seen',
      items: ladder.entries.map((entry) => ({
        left: entry.active ? '▸' : ' ',
        text: entry.label,
        right: entry.bandwidth ? fmt.bitrate(entry.bandwidth) : '—',
        tone: entry.active ? 'active' : '',
        // HLS rungs carry their own playlist URL, so a single quality can be
        // opened in an external player rather than the whole ladder.
        copy: entry.url || undefined,
        title: [entry.codecs, entry.videoRange, entry.url ? 'click to copy this rung’s URL' : null, entry.url]
          .filter(Boolean)
          .join('\n') || undefined,
      })),
    });

    // ---- Quality changes (PRD §27)
    sections.push({
      id: 'changes',
      title: 'QUALITY CHANGES',
      count: video.qualityChanges.length || null,
      emptyText: 'none since attach',
      items: video.qualityChanges
        .slice()
        .reverse()
        .map((change) => ({
          left: fmt.timeOfDay(change.at),
          text: `${change.from} → ${change.to}`,
          tone: change.direction === 'up' ? 'up' : 'down',
        })),
    });

    // ---- Event log (PRD §30), with confirmed alerts folded in so one list
    // answers "what happened, and when" without cross-referencing two others.
    const eventItems = video.events.map((event) => ({
      at: event.at,
      left: fmt.timeOfDay(event.at),
      text: eventLabel(event),
      right: event.buffered == null ? '' : `${event.buffered.toFixed(1)}s`,
      tone: event.type === 'error' ? 'bad' : event.type === 'waiting' || event.type === 'stalled' ? 'down' : event.type === 'playing' ? 'up' : '',
    }));
    for (const entry of alerts.log) {
      eventItems.push({
        at: entry.at,
        left: fmt.timeOfDay(entry.at),
        text: `⚠ ${entry.label} — ${entry.detail}`,
        right: entry.sessionSec == null ? '' : fmt.clock(entry.sessionSec),
        tone: entry.severity === 'bad' ? 'bad' : 'down',
      });
    }
    eventItems.sort((a, b) => b.at - a.at);
    sections.push({
      id: 'events',
      title: 'EVENT LOG',
      count: eventItems.length || null,
      emptyText: 'no events yet',
      items: eventItems,
    });

    // ---- Media requests (PRD §22)
    sections.push({
      id: 'requests',
      title: 'MEDIA REQUESTS',
      count: network.requestCount || null,
      emptyText: 'no media requests observed',
      items: network.recent.map((request) => ({
        left: kindGlyph(request.kind),
        text: fmt.shortUrl(request.url, 30),
        right: [request.bytes ? fmt.bytes(request.bytes) : null, request.durationMs ? `${Math.round(request.durationMs)}ms` : null].filter(Boolean).join(' · ') || '—',
        tone: request.status && request.status >= 400 ? 'bad' : '',
        title: `${request.kind || 'media'} · ${request.url}`,
      })),
    });

    return {
      badge: quality.label || fmt.dims(video.videoWidth, video.videoHeight),
      hero: {
        value: quality.label || (video.videoWidth ? fmt.dims(video.videoWidth, video.videoHeight) : 'No signal'),
        meta: heroMeta,
        tone: heroTone,
      },
      status: statusLine(snapshot),
      alerts,
      sections,
    };
  }

  function describeScaling(video) {
    if (!video.videoWidth || !video.renderedWidth) return fmt.UNAVAILABLE;
    const physical = video.renderedWidth * video.devicePixelRatio;
    const ratio = physical / video.videoWidth;
    if (Math.abs(ratio - 1) < 0.02) return '1:1 (native)';
    return ratio > 1 ? `upscaled ${ratio.toFixed(2)}×` : `downscaled ${ratio.toFixed(2)}×`;
  }

  function scalingTone(video) {
    if (!video.videoWidth || !video.renderedWidth) return 'dim';
    const ratio = (video.renderedWidth * video.devicePixelRatio) / video.videoWidth;
    if (Math.abs(ratio - 1) < 0.02) return 'good';
    return ratio > 1.05 ? 'warn' : 'dim';
  }

  function presentedTone(video) {
    if (video.presentedPerSecond == null || video.fps == null) return 'dim';
    if (video.paused) return 'dim';
    const expected = video.fps * (video.playbackRate || 1);
    const ratio = video.presentedPerSecond / expected;
    if (ratio < 0.9) return 'bad';
    if (ratio < 0.98) return 'warn';
    return 'good';
  }

  function currentRangeText(video) {
    const ranges = video.bufferedRanges;
    if (!ranges.length) return fmt.UNAVAILABLE;
    const t = video.currentTime;
    for (const range of ranges) {
      if (t >= range.start - 0.25 && t <= range.end + 0.25) {
        return `${fmt.clock(range.start)} – ${fmt.clock(range.end)}`;
      }
    }
    return 'outside buffered range';
  }

  /**
   * Absolute latency bands. Broadcast television runs 5-10 s ahead of the event
   * and is what a viewer compares against, so a standard stream is fine under
   * ~10 s and visibly behind past 20 s. A low-latency stream is held to its own,
   * much tighter expectation.
   */
  function latencyTone(seconds, lowLatency) {
    if (seconds == null) return 'dim';
    if (lowLatency) return seconds <= 5 ? 'good' : seconds <= 10 ? 'warn' : 'bad';
    return seconds <= 10 ? 'good' : seconds <= 20 ? 'warn' : 'bad';
  }

  /**
   * Judge the measured distance from the live edge against the stream's declared
   * hold-back. This is the comparison that localises a latency problem: within
   * target means delivery is the cause, beyond target means the player is.
   */
  function holdBackVerdict(edgeDistance, target) {
    if (edgeDistance == null || !target || !target.holdBack) return null;
    const ratio = edgeDistance / target.holdBack;
    if (ratio <= 1.25) return { tone: 'good', text: 'within target' };
    if (ratio <= 2) return { tone: 'warn', text: `${ratio.toFixed(1)}x target` };
    return { tone: 'bad', text: `${ratio.toFixed(1)}x target` };
  }

  /** Caption health, phrased so the failure case is unmistakable. */
  function captionRow(tracks) {
    const U = fmt.UNAVAILABLE;
    if (!tracks) return { value: U, tone: 'dim', title: undefined };
    const c = tracks.caption;
    switch (c.state) {
      case 'flowing':
        return { value: `${c.track.label || c.track.language || c.track.kind} · ${fmt.int(c.cues)} cues`, tone: 'good',
                 title: 'Cues are arriving' };
      case 'stalled':
        return { value: `no new cues for ${Math.round(c.staleSeconds)}s`, tone: 'bad',
                 title: 'A caption track is selected and playback is advancing, but no new cues have arrived. This is what a silently failed caption feed looks like.' };
      case 'no cues':
        return { value: 'selected, but empty', tone: 'bad',
                 title: 'A caption track is selected and carries no cues at all.' };
      case 'off':
        return { value: `${tracks.text.length} available, none on`, tone: 'dim', title: undefined };
      default:
        return { value: 'none offered', tone: 'dim', title: 'The page exposes no text tracks on this element.' };
    }
  }

  function networkActivityText(network) {
    if (!network.inFlightCount) return '0 B';
    const bytes = network.inFlightBytes ? fmt.bytes(network.inFlightBytes) : null;
    const unknown = network.inFlightUnknownSizes ? `${network.inFlightUnknownSizes} unsized` : null;
    const detail = [bytes, unknown].filter(Boolean).join(' + ');
    return `${detail || '—'} in ${network.inFlightCount}`;
  }

  function bitrateText(video, stream) {
    if (video.measuredVideoBitrate) return fmt.bitrate(video.measuredVideoBitrate, true);
    if (stream.appendBitrate) return fmt.bitrate(stream.appendBitrate, true);
    return fmt.UNAVAILABLE;
  }

  function eventLabel(event) {
    if (event.type === 'rebuffer-end') return `Rebuffer ${(event.rebufferMs / 1000).toFixed(2)}s`;
    if (event.type === 'error') return `Error ${event.error || ''}`.trim();
    return event.type.charAt(0).toUpperCase() + event.type.slice(1);
  }

  function kindGlyph(kind) {
    switch (kind) {
      case 'hls-manifest':
        return 'M3U8';
      case 'dash-manifest':
        return 'MPD';
      case 'smooth-manifest':
        return 'ISM';
      case 'segment':
        return 'SEG';
      case 'media-file':
        return 'FILE';
      case 'text-track':
        return 'TEXT';
      default:
        return '—';
    }
  }

  function statusLine(snapshot) {
    const parts = [fmt.timeOfDay(snapshot.capturedAt), `${snapshot.videoCount} video${snapshot.videoCount === 1 ? '' : 's'}`];
    if (state.settings.updateMs) parts.push(`${(1000 / state.settings.updateMs).toFixed(state.settings.updateMs === 500 ? 0 : 1)} Hz`);
    if (!snapshot.isTopFrame) parts.push('iframe');
    return parts.join(' · ');
  }

  // ===========================================================================
  // Copy / export (PRD §33, §34)
  // ===========================================================================

  function toText(snapshot, view) {
    const lines = [];
    lines.push('Spyglass — Video Playback Inspector');
    lines.push(`URL: ${snapshot.url}`);
    lines.push(`Captured: ${new Date(snapshot.capturedAt).toISOString()}`);
    lines.push('');
    lines.push(`QUALITY: ${view.hero.value}`);
    lines.push('');

    const width = 22;

    // Stream URLs go in full, not shortened: the point of pasting them into a
    // report is that someone else can open them.
    const urls = snapshot.streamUrls || { list: [], encryptionNote: null };
    if (urls.list.length) {
      lines.push('STREAM URLS');
      for (const entry of urls.list) lines.push(`${entry.label.padEnd(width)}${entry.url}`);
      if (urls.encryptionNote) {
        lines.push(`${'Encryption'.padEnd(width)}${urls.encryptionNote}`);
      }
      lines.push('');
    }

    for (const section of view.sections) {
      // Already emitted above, in full.
      if (section.id === 'urls') continue;
      if (section.rows) {
        const rows = section.rows.filter((row) => row.value !== fmt.UNAVAILABLE);
        if (!rows.length) continue;
        lines.push(section.title);
        for (const row of rows) lines.push(`${row.label.padEnd(width)}${row.value}`);
        lines.push('');
      } else if (section.items && section.items.length) {
        lines.push(section.title);
        for (const item of section.items) {
          lines.push(`${(item.left || '').padEnd(9)}${item.text}${item.right ? `   ${item.right}` : ''}`);
        }
        lines.push('');
      } else if (section.charts) {
        // Sparklines cannot be pasted, but their current readings can, along
        // with the min/max the window actually covered. Series that never
        // produced a sample are left out rather than pasted as "Unavailable".
        const charted = section.charts
          .map((chart) => ({ chart, usable: chart.values.filter((v) => Number.isFinite(v)) }))
          .filter(({ usable }) => usable.length > 0);
        if (!charted.length) continue;
        lines.push(`${section.title} (last ${section.count || '—'})`);
        for (const { chart, usable } of charted) {
          const range = usable.length > 1
            ? `   [min ${formatChartBound(chart.key, Math.min(...usable))}, max ${formatChartBound(chart.key, Math.max(...usable))}]`
            : '';
          lines.push(`${chart.label.padEnd(width)}${chart.value}${range}`);
        }
        lines.push('');
      }
    }
    return lines.join('\n').trimEnd();
  }

  /** Units for the min/max bounds quoted next to each sparkline in Copy Stats. */
  function formatChartBound(key, value) {
    if (key === 'buffer') return fmt.secs(value, 1);
    if (key === 'activity') return fmt.bytes(value);
    return fmt.bitrate(value);
  }

  function copyToClipboard(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(() => true, () => legacyCopy(text));
      }
    } catch {
      /* fall through */
    }
    return Promise.resolve(legacyCopy(text));
  }

  function legacyCopy(text) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function exportJson(snapshot) {
    try {
      const payload = JSON.stringify(snapshot, jsonReplacer, 2);
      const blob = new Blob([payload], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const stamp = new Date(snapshot.capturedAt).toISOString().replace(/[:.]/g, '-');
      link.href = url;
      link.download = `spyglass-${stamp}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      return true;
    } catch {
      return false;
    }
  }

  /** The whole-session CSV, saved through the same anchor-click path as the JSON. */
  function exportTimeline(snapshot) {
    try {
      const blob = new Blob([sessionCsv(snapshot)], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const stamp = new Date(snapshot.capturedAt).toISOString().replace(/[:.]/g, '-');
      link.href = url;
      link.download = `spyglass-timeline-${stamp}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      return true;
    } catch {
      return false;
    }
  }

  /** Drop the internal marker the ladder matcher adds. */
  function jsonReplacer(key, value) {
    return key === '__match' ? undefined : value;
  }

  // ===========================================================================
  // Update loop
  // ===========================================================================

  function tick() {
    const monitor = selectedMonitor();
    if (!monitor || !monitor.isAlive()) {
      syncMonitors(deepFindVideos());
    }
    // Re-evaluate automatic selection every tick so the overlay follows the
    // action — e.g. when a pre-roll ad ends and the main player starts. Manual
    // selections from the popup are left alone.
    if (!state.manualSelection) chooseSelection();
    const snapshot = buildSnapshot();
    state.lastSnapshot = snapshot;
    if (!snapshot) {
      state.lastView = null;
      if (state.overlay && state.overlay.visible) {
        state.overlay.render(emptyView());
      }
      return;
    }
    const view = buildView(snapshot);
    state.lastView = view;
    if (state.overlay && state.overlay.visible) state.overlay.render(view);
  }

  function emptyView() {
    return {
      badge: '—',
      hero: { value: 'No video', meta: 'nothing detected', tone: 'warn' },
      status: `${state.monitors.size} videos`,
      sections: [
        {
          id: 'video',
          title: 'VIDEO',
          rows: [{ key: 'none', label: 'Status', value: 'No <video> element detected', tone: 'dim' }],
        },
      ],
    };
  }

  function restartTimer() {
    const interval = document.hidden ? Math.max(state.settings.updateMs, HIDDEN_UPDATE_MS) : state.settings.updateMs;
    if (state.timer && state.currentIntervalMs === interval) return;
    if (state.timer) clearInterval(state.timer);
    state.currentIntervalMs = interval;
    state.timer = setInterval(tick, interval);
  }

  function stopTimer() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    state.currentIntervalMs = null;
  }

  document.addEventListener('visibilitychange', () => {
    if (state.enabled) restartTimer();
  });

  // Periodic rescan catches players created inside shadow roots, which emit no
  // mutation records we can see and whose media events do not escape the root.
  setInterval(() => {
    if (!state.enabled && state.monitors.size) return;
    syncMonitors(deepFindVideos());
  }, SCAN_INTERVAL_MS);

  // ===========================================================================
  // Enable / disable
  // ===========================================================================

  function setEnabled(enabled) {
    if (enabled === state.enabled) {
      if (enabled && state.overlay) state.overlay.mount();
      return;
    }
    state.enabled = enabled;

    if (enabled) {
      rescan();
      connectPort();
      if (!state.overlay) {
        state.overlay = new VPI.Overlay({ onCommand: handleOverlayCommand, settings: state.settings });
      }
      state.overlay.mount();
      state.overlay.restore(state.prefs);
      state.overlay.setCompact(state.settings.compact);
      tick();
      restartTimer();
    } else {
      stopTimer();
      if (state.overlay) state.overlay.unmount();
    }
  }

  function handleOverlayCommand(command, payload) {
    switch (command) {
      case 'close':
        setEnabled(false);
        break;
      case 'copy-value':
        // A stream URL or a single ABR rung, copied from a clicked row.
        if (payload) {
          copyToClipboard(payload).then((ok) => {
            if (state.overlay) state.overlay.flash(ok ? 'Copied to clipboard' : 'Copy blocked by page');
          });
        }
        break;
      case 'copy':
        if (state.lastSnapshot && state.lastView) {
          copyToClipboard(toText(state.lastSnapshot, state.lastView)).then((ok) => {
            if (state.overlay) state.overlay.flash(ok ? 'stats copied' : 'copy blocked by page');
          });
        }
        break;
      case 'export':
        if (state.lastSnapshot) {
          const ok = exportJson(state.lastSnapshot);
          if (state.overlay) state.overlay.flash(ok ? 'JSON exported' : 'export failed');
        }
        break;
      case 'timeline':
        if (state.lastSnapshot) {
          const saved = exportTimeline(state.lastSnapshot);
          if (state.overlay) {
            state.overlay.flash(saved
              ? `timeline exported · ${state.session.samples.length} samples`
              : 'timeline export failed');
          }
        }
        break;
      case 'persist':
        savePrefs();
        break;
      default:
        break;
    }
  }

  // ===========================================================================
  // Storage
  // ===========================================================================

  function loadSettings() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(['vpi:settings', 'vpi:prefs'], (result) => {
          if (chrome.runtime.lastError) {
            resolve();
            return;
          }
          state.settings = { ...DEFAULT_SETTINGS, ...(result['vpi:settings'] || {}) };
          state.prefs = result['vpi:prefs'] || null;
          resolve();
        });
      } catch {
        resolve();
      }
    });
  }

  function savePrefs() {
    if (!state.overlay) return;
    try {
      chrome.storage.local.set({ 'vpi:prefs': state.overlay.prefs() });
    } catch {
      /* extension context invalidated (reload) — nothing to do */
    }
  }

  // ===========================================================================
  // Popup messaging
  // ===========================================================================

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!message || typeof message.type !== 'string') return false;

    switch (message.type) {
      case 'vpi:screenshot': {
        const video = selectedMonitor()?.video;
        try {
          if (!video?.videoWidth) throw new Error('No video frame yet');
          const canvas = document.createElement('canvas');
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          canvas.getContext('2d').drawImage(video, 0, 0);
          respond({ ok: true, url: canvas.toDataURL('image/png') });
        } catch (error) {
          respond({ ok: false, reason: error.name === 'SecurityError' ? 'This site blocks frame capture' : error.message });
        }
        return false;
      }
      case 'vpi:getMeta': {
        const read = (s) => document.querySelector(s)?.content || '';
        if (/(^|\.)youtube\.com$/.test(location.hostname)) {
          const texts = (s) => Array.from(document.querySelectorAll(s), (el) => el.textContent.trim());
          respond({
            title: texts('ytd-watch-metadata h1')[0] || document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/, ''),
            description: texts('#description-inline-expander yt-attributed-string, ytd-watch-metadata #attributed-snippet-text')
              .sort((a, b) => b.length - a.length)[0] || '',
          });
          return false;
        }
        respond({
          title: read('meta[property="og:title"]') || document.title,
          description: read('meta[property="og:description"]') || read('meta[name="description"]'),
        });
        return false;
      }
      case 'vpi:ping': {
        const videos = [];
        for (const monitor of state.monitors.values()) videos.push(monitor.describe());
        respond({
          ok: true,
          url: location.href,
          title: document.title,
          isTopFrame: window === window.top,
          enabled: state.enabled,
          selectedId: state.selectedId,
          manualSelection: state.manualSelection,
          settings: state.settings,
          videos,
        });
        return false;
      }
      case 'vpi:setEnabled':
        setEnabled(!!message.enabled);
        respond({ ok: true, enabled: state.enabled });
        return false;
      case 'vpi:toggleOverlay':
        // From the keyboard shortcut, which is the only route in fullscreen.
        setEnabled(!state.enabled);
        respond({ ok: true, enabled: state.enabled });
        return false;
      case 'vpi:select':
        state.selectedId = message.id;
        state.manualSelection = true;
        if (state.enabled) tick();
        respond({ ok: true, selectedId: state.selectedId });
        return false;
      case 'vpi:refresh':
        rescan();
        if (state.enabled) tick();
        respond({ ok: true, videoCount: state.monitors.size, selectedId: state.selectedId });
        return false;
      case 'vpi:getStats': {
        // Build fresh so the popup works even while the overlay is disabled.
        const snapshot = buildSnapshot();
        if (!snapshot) {
          respond({ ok: false, reason: 'no video selected' });
          return false;
        }
        const view = buildView(snapshot);
        respond({
          ok: true,
          snapshot: JSON.parse(JSON.stringify(snapshot, jsonReplacer)),
          text: toText(snapshot, view),
          badge: view.badge,
          hero: view.hero,
          // The full view model lets the side panel render the same sections the
          // overlay does, from one source of truth.
          view: { badge: view.badge, hero: view.hero, status: view.status, sections: view.sections },
        });
        return false;
      }
      case 'vpi:getTimeline': {
        const snapshot = buildSnapshot();
        if (!snapshot) {
          respond({ ok: false, reason: 'no video selected' });
          return false;
        }
        respond({ ok: true, csv: sessionCsv(snapshot), samples: state.session.samples.length, columns: SESSION_COLUMNS });
        return false;
      }
      case 'vpi:exportTimeline': {
        const snapshot = buildSnapshot();
        if (!snapshot) {
          respond({ ok: false, reason: 'no video selected' });
          return false;
        }
        respond({ ok: exportTimeline(snapshot), samples: state.session.samples.length });
        return false;
      }
      case 'vpi:setSettings': {
        if (message.reset) {
          state.prefs = null;
          state.overlay?.resetPrefs();
        }
        state.settings = { ...state.settings, ...(message.settings || {}) };
        try {
          chrome.storage.local.set({ 'vpi:settings': state.settings });
        } catch {
          /* ignore */
        }
        if (state.overlay) state.overlay.setCompact(state.settings.compact);
        if (state.enabled) {
          stopTimer();
          restartTimer();
        }
        respond({ ok: true, settings: state.settings });
        return false;
      }
      default:
        return false;
    }
  });

  // ===========================================================================
  // Boot
  // ===========================================================================

  const boot = () => {
    startObserving();
    syncMonitors(deepFindVideos());
    connectPort();
    loadSettings().then(() => {
      if (state.settings.autoEnable) setEnabled(true);
    });
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // evaluateAlerts and sessionCsv are exposed for the browser suite: both are
  // pure given a snapshot, which makes them the cheapest things to assert on.
  // The derivations below are pure given their inputs, which makes them the
  // cheapest things in the codebase to assert on — and the ones most worth
  // asserting, since each encodes a judgement call rather than a lookup.
  VPI.controller = {
    state, buildSnapshot, buildView, toText, setEnabled,
    sessionCsv, SESSION_COLUMNS, evaluateAlerts, ALERT_RULES,
    deriveCmcd, deriveManifestHealth, deriveStartup, requestDecodeInfo, decodeInfoFor,
  };
})();
