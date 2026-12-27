/**
 * Per-element playback monitor.
 *
 * Everything here is read from standard media APIs on the element itself — no
 * video data is touched or copied. One instance is attached per <video> the
 * page exposes; only the selected one is polled for a full snapshot.
 */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  if (VPI.VideoMonitor) return;

  const MAX_EVENTS = 40;
  const MAX_QUALITY_CHANGES = 20;
  const FPS_WINDOW_MS = 3000;
  const DROP_WINDOW_MS = 10000;
  const BITRATE_WINDOW_MS = 8000;

  /** Media events worth logging (PRD §30). */
  const LOGGED_EVENTS = [
    'loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough',
    'play', 'playing', 'pause', 'ended', 'waiting', 'stalled', 'suspend',
    'abort', 'emptied', 'seeking', 'seeked', 'error', 'ratechange', 'resize',
    'encrypted', 'enterpictureinpicture', 'leavepictureinpicture',
  ];

  /** Events that never need a log row but do drive internal bookkeeping. */
  const SILENT_EVENTS = ['timeupdate', 'progress'];

  const MEDIA_ERROR_NAMES = {
    1: 'MEDIA_ERR_ABORTED',
    2: 'MEDIA_ERR_NETWORK',
    3: 'MEDIA_ERR_DECODE',
    4: 'MEDIA_ERR_SRC_NOT_SUPPORTED',
  };

  const READY_STATES = ['HAVE_NOTHING', 'HAVE_METADATA', 'HAVE_CURRENT_DATA', 'HAVE_FUTURE_DATA', 'HAVE_ENOUGH_DATA'];
  const NETWORK_STATES = ['NETWORK_EMPTY', 'NETWORK_IDLE', 'NETWORK_LOADING', 'NETWORK_NO_SOURCE'];

  let nextId = 1;

  class VideoMonitor {
    constructor(video) {
      this.video = video;
      this.id = `v${nextId++}`;
      this.attachedAt = performance.now();

      // Whether playback was already under way when we attached — startup time
      // is not measurable in that case (PRD §32).
      this.attachedMidPlayback = video.currentTime > 0.5 || video.readyState >= 3;

      this.events = [];
      this.qualityChanges = [];
      this.frameSamples = [];
      this.dropSamples = [];
      this.bitrateSamples = [];

      this.loadStartAt = null;
      this.firstFrameAt = null;
      this.startupMs = null;
      this.hasPlayed = false;
      this.rvfcSupported = typeof video.requestVideoFrameCallback === 'function';
      this.rvfcHandle = null;
      this.rvfcSeenFrame = false;

      this.rebuffer = { count: 0, totalMs: 0, lastMs: null, startedAt: null };
      this.lastResolution = null;
      // Cue-flow tracking: a caption track that exists but stops receiving cues
      // is a silent failure, so the count is watched over time.
      this.lastCueCount = null;
      this.lastCueChangeAt = null;
      this.lastError = null;
      this.encryptedInitDataTypes = [];
      this.seekingSince = null;

      this._boundHandler = (event) => this._onEvent(event);
      this._attached = false;
    }

    // -------------------------------------------------------------------------
    // Lifecycle
    // -------------------------------------------------------------------------

    attach() {
      if (this._attached) return;
      this._attached = true;
      for (const type of LOGGED_EVENTS.concat(SILENT_EVENTS)) {
        this.video.addEventListener(type, this._boundHandler, { passive: true });
      }
      if (this.video.videoWidth && this.video.videoHeight) {
        this.lastResolution = { width: this.video.videoWidth, height: this.video.videoHeight };
      }
      this._startFrameLoop();
    }

    detach() {
      if (!this._attached) return;
      this._attached = false;
      for (const type of LOGGED_EVENTS.concat(SILENT_EVENTS)) {
        this.video.removeEventListener(type, this._boundHandler);
      }
      if (this.rvfcHandle !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
        try {
          this.video.cancelVideoFrameCallback(this.rvfcHandle);
        } catch {
          /* ignore */
        }
      }
      this.rvfcHandle = null;
    }

    isAlive() {
      return this.video.isConnected;
    }

    // -------------------------------------------------------------------------
    // Event handling
    // -------------------------------------------------------------------------

    _onEvent(event) {
      const type = event.type;
      const now = performance.now();

      switch (type) {
        case 'loadstart':
          this.loadStartAt = now;
          this.firstFrameAt = null;
          this.startupMs = null;
          this.attachedMidPlayback = false;
          this.frameSamples = [];
          this.bitrateSamples = [];
          break;
        case 'playing':
          this.hasPlayed = true;
          this._endRebuffer(now);
          break;
        case 'play':
          this.hasPlayed = true;
          break;
        case 'waiting':
        case 'stalled':
          this._beginRebuffer(now);
          break;
        case 'seeking':
          this.seekingSince = now;
          // A seek invalidates the FPS window, which is measured against media time.
          this.frameSamples = [];
          this.bitrateSamples = [];
          break;
        case 'seeked':
          this.seekingSince = null;
          break;
        case 'error': {
          const err = this.video.error;
          this.lastError = err
            ? { code: err.code, name: MEDIA_ERROR_NAMES[err.code] || `code ${err.code}`, message: err.message || null }
            : { code: null, name: 'unknown', message: null };
          break;
        }
        case 'encrypted': {
          const initDataType = event.initDataType || null;
          if (initDataType && !this.encryptedInitDataTypes.includes(initDataType)) {
            this.encryptedInitDataTypes.push(initDataType);
          }
          if (VPI.bridge) VPI.bridge.reportEncrypted(initDataType);
          break;
        }
        case 'resize':
          this._checkResolutionChange();
          break;
        case 'timeupdate':
          // Playback resuming without a `playing` event still ends a rebuffer.
          if (this.rebuffer.startedAt !== null && !this.video.paused && !this.video.seeking) {
            this._endRebuffer(now);
          }
          break;
        default:
          break;
      }

      if (LOGGED_EVENTS.includes(type)) this._log(type);
    }

    _log(type, extra) {
      const detail = { type, at: Date.now(), buffered: this._bufferAhead() };
      if (extra) Object.assign(detail, extra);
      if (type === 'error' && this.lastError) detail.error = this.lastError.name;
      this.events.push(detail);
      if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    }

    _beginRebuffer(now) {
      if (this.rebuffer.startedAt !== null) return;
      // Buffering before the first frame is startup, not a rebuffer.
      if (!this.hasPlayed || this.firstFrameAt === null) return;
      if (this.video.paused || this.video.seeking || this.video.ended) return;
      this.rebuffer.startedAt = now;
    }

    _endRebuffer(now) {
      if (this.rebuffer.startedAt === null) return;
      const duration = now - this.rebuffer.startedAt;
      this.rebuffer.startedAt = null;
      // Sub-frame stalls are noise, not user-visible rebuffers.
      if (duration < 60) return;
      this.rebuffer.count += 1;
      this.rebuffer.totalMs += duration;
      this.rebuffer.lastMs = duration;
      this._log('rebuffer-end', { rebufferMs: Math.round(duration) });
    }

    _checkResolutionChange() {
      const { videoWidth: width, videoHeight: height } = this.video;
      if (!width || !height) return;
      const prev = this.lastResolution;
      if (prev && prev.width === width && prev.height === height) return;
      if (prev) {
        this.qualityChanges.push({
          at: Date.now(),
          from: `${prev.width}×${prev.height}`,
          to: `${width}×${height}`,
          direction: width * height > prev.width * prev.height ? 'up' : 'down',
        });
        if (this.qualityChanges.length > MAX_QUALITY_CHANGES) {
          this.qualityChanges.splice(0, this.qualityChanges.length - MAX_QUALITY_CHANGES);
        }
      }
      this.lastResolution = { width, height };
    }

    // -------------------------------------------------------------------------
    // Frame callbacks — FPS measurement (PRD §17)
    // -------------------------------------------------------------------------

    _startFrameLoop() {
      if (!this.rvfcSupported) return;
      const step = (now, metadata) => {
        this.rvfcHandle = null;
        try {
          this._onFrame(now, metadata);
        } catch {
          /* never let a bad sample stop the loop */
        }
        if (this._attached) {
          try {
            this.rvfcHandle = this.video.requestVideoFrameCallback(step);
          } catch {
            this.rvfcSupported = false;
          }
        }
      };
      try {
        this.rvfcHandle = this.video.requestVideoFrameCallback(step);
      } catch {
        this.rvfcSupported = false;
      }
    }

    _onFrame(now, metadata) {
      this.rvfcSeenFrame = true;
      if (this.firstFrameAt === null) {
        this.firstFrameAt = performance.now();
        const origin = this.loadStartAt !== null ? this.loadStartAt : this.attachedMidPlayback ? null : this.attachedAt;
        if (origin !== null) this.startupMs = this.firstFrameAt - origin;
      }

      const sample = {
        wall: now,
        mediaTime: metadata && Number.isFinite(metadata.mediaTime) ? metadata.mediaTime : null,
        presented: metadata && Number.isFinite(metadata.presentedFrames) ? metadata.presentedFrames : null,
      };
      const samples = this.frameSamples;
      const last = samples[samples.length - 1];
      // Discontinuity (seek, source switch) — start a fresh window.
      if (last && sample.mediaTime !== null && last.mediaTime !== null && sample.mediaTime < last.mediaTime - 0.05) {
        samples.length = 0;
      }
      samples.push(sample);
      while (samples.length > 2 && now - samples[0].wall > FPS_WINDOW_MS) samples.shift();
    }

    /**
     * Presented frames per second of *media* time. Unaffected by playbackRate,
     * but it under-reports the stream's rate when the compositor is dropping
     * frames, so it is only the fallback estimator — see _qualityFps().
     */
    _rvfcFps() {
      const samples = this.frameSamples;
      if (samples.length < 2) return null;
      const first = samples[0];
      const last = samples[samples.length - 1];
      if (first.presented === null || last.presented === null) return this._wallFps();
      const frames = last.presented - first.presented;
      const media = last.mediaTime !== null && first.mediaTime !== null ? last.mediaTime - first.mediaTime : null;
      if (media !== null && media > 0.4 && frames > 0) return frames / media;
      // Not enough media time yet (or a paused element): fall back to wall clock.
      return this._wallFps();
    }

    /** Fallback: frames per second of wall clock, corrected for playback rate. */
    _wallFps() {
      const samples = this.frameSamples;
      if (samples.length < 2) return null;
      const first = samples[0];
      const last = samples[samples.length - 1];
      const seconds = (last.wall - first.wall) / 1000;
      if (seconds < 0.5) return null;
      const frames = first.presented !== null && last.presented !== null ? last.presented - first.presented : samples.length - 1;
      if (frames <= 0) return null;
      const rate = this.video.playbackRate || 1;
      return frames / seconds / rate;
    }

    /** Frames actually presented per second of wall clock (display health). */
    _presentedPerSecond() {
      const samples = this.frameSamples;
      if (samples.length < 2) return null;
      const first = samples[0];
      const last = samples[samples.length - 1];
      if (first.presented === null || last.presented === null) return null;
      const seconds = (last.wall - first.wall) / 1000;
      if (seconds < 0.5) return null;
      const frames = last.presented - first.presented;
      return frames > 0 ? frames / seconds : 0;
    }

    /**
     * The stream's frame rate: created frames per second of media time.
     *
     * `totalVideoFrames` counts every frame the decoder created, including ones
     * later dropped, so this reads the true content rate even while the display
     * is dropping frames — precisely the case this tool exists to diagnose.
     * That makes it the primary FPS estimator, with _rvfcFps() as the fallback
     * for the first second and for elements without the quality API.
     */
    _qualityFps(quality) {
      if (!quality) return null;
      const now = performance.now();
      this.dropSamples.push({ at: now, total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames, mediaTime: this.video.currentTime });
      while (this.dropSamples.length > 2 && now - this.dropSamples[0].at > DROP_WINDOW_MS) this.dropSamples.shift();
      const samples = this.dropSamples;
      if (samples.length < 2) return null;
      const first = samples[0];
      const last = samples[samples.length - 1];
      const media = last.mediaTime - first.mediaTime;
      const frames = last.total - first.total;
      if (media > 0.5 && frames > 0) return frames / media;
      return null;
    }

    // -------------------------------------------------------------------------
    // Buffer / bitrate
    // -------------------------------------------------------------------------

    _bufferAhead() {
      const video = this.video;
      const ranges = video.buffered;
      if (!ranges || ranges.length === 0) return null;
      const t = video.currentTime;
      for (let i = 0; i < ranges.length; i += 1) {
        if (t >= ranges.start(i) - 0.25 && t <= ranges.end(i) + 0.25) return Math.max(0, ranges.end(i) - t);
      }
      return 0;
    }

    _bufferBehind() {
      const video = this.video;
      const ranges = video.buffered;
      if (!ranges || ranges.length === 0) return null;
      const t = video.currentTime;
      for (let i = 0; i < ranges.length; i += 1) {
        if (t >= ranges.start(i) - 0.25 && t <= ranges.end(i) + 0.25) return Math.max(0, t - ranges.start(i));
      }
      return 0;
    }

    _bufferedRanges() {
      const ranges = this.video.buffered;
      if (!ranges) return [];
      const out = [];
      for (let i = 0; i < ranges.length; i += 1) out.push({ start: ranges.start(i), end: ranges.end(i) });
      return out;
    }

    /**
     * Measured bitrate from Chrome's decoded-byte counters, divided by the media
     * time those bytes covered. Works for MSE and progressive playback alike,
     * and unlike Resource Timing it is unaffected by cross-origin opacity.
     *
     * @returns {{video: number|null, audio: number|null}}
     */
    _measuredBitrates() {
      const video = this.video;
      const videoBytes = video.webkitVideoDecodedByteCount;
      const audioBytes = video.webkitAudioDecodedByteCount;
      if (!Number.isFinite(videoBytes) || videoBytes <= 0) return { video: null, audio: null };

      const now = performance.now();
      const samples = this.bitrateSamples;
      const last = samples[samples.length - 1];
      if (!last || now - last.at > 400) {
        samples.push({
          at: now,
          videoBytes,
          audioBytes: Number.isFinite(audioBytes) ? audioBytes : null,
          mediaTime: video.currentTime,
        });
        while (samples.length > 2 && now - samples[0].at > BITRATE_WINDOW_MS) samples.shift();
      }
      if (samples.length < 2) return { video: null, audio: null };

      const first = samples[0];
      const latest = samples[samples.length - 1];
      const media = latest.mediaTime - first.mediaTime;
      if (media <= 1) return { video: null, audio: null };

      const dVideo = latest.videoBytes - first.videoBytes;
      const dAudio = first.audioBytes !== null && latest.audioBytes !== null ? latest.audioBytes - first.audioBytes : null;
      return {
        video: dVideo > 0 ? (dVideo * 8) / media : null,
        audio: dAudio !== null && dAudio > 0 ? (dAudio * 8) / media : null,
      };
    }

    /**
     * Caption and audio track state.
     *
     * `audioTracks` is not enabled by default in Chrome, so it usually reads as
     * unavailable rather than empty — those are different facts and are reported
     * differently.
     */
    _tracks() {
      const video = this.video;
      const out = { text: [], audio: null, audioSupported: false, caption: { state: 'none', track: null, cues: null, staleSeconds: null } };

      try {
        const tracks = video.textTracks;
        if (tracks) {
          for (let i = 0; i < tracks.length; i += 1) {
            const t = tracks[i];
            out.text.push({
              kind: t.kind || null,
              label: t.label || null,
              language: t.language || null,
              mode: t.mode,
              cues: t.cues ? t.cues.length : null,
              activeCues: t.activeCues ? t.activeCues.length : 0,
            });
          }
        }
      } catch {
        /* a page may define a throwing textTracks getter */
      }

      try {
        const tracks = video.audioTracks;
        if (tracks) {
          out.audioSupported = true;
          out.audio = [];
          for (let i = 0; i < tracks.length; i += 1) {
            const t = tracks[i];
            out.audio.push({ label: t.label || null, language: t.language || null, enabled: !!t.enabled, kind: t.kind || null });
          }
        }
      } catch {
        /* ignore */
      }

      // A track the user can actually see, or one being buffered by the player.
      const active = out.text.find((t) => t.mode === 'showing') || out.text.find((t) => t.mode === 'hidden') || null;
      const now = performance.now();
      if (!active) {
        out.caption.state = out.text.length ? 'off' : 'none';
        this.lastCueCount = null;
        this.lastCueChangeAt = null;
        return out;
      }

      out.caption.track = active;
      out.caption.cues = active.cues;
      if (active.cues !== this.lastCueCount) {
        this.lastCueCount = active.cues;
        this.lastCueChangeAt = now;
      }
      const stale = this.lastCueChangeAt === null ? null : (now - this.lastCueChangeAt) / 1000;
      out.caption.staleSeconds = stale;

      if (!active.cues) out.caption.state = 'no cues';
      // Only call it stalled while playback is actually advancing.
      else if (stale !== null && stale > 15 && !video.paused && !video.ended) out.caption.state = 'stalled';
      else out.caption.state = 'flowing';
      return out;
    }

    // -------------------------------------------------------------------------
    // Snapshot
    // -------------------------------------------------------------------------

    /** Cheap descriptor for the popup's video list. */
    describe() {
      const video = this.video;
      const rect = video.getBoundingClientRect();
      return {
        id: this.id,
        tag: describeElement(video),
        width: video.videoWidth || null,
        height: video.videoHeight || null,
        renderedWidth: Math.round(rect.width),
        renderedHeight: Math.round(rect.height),
        area: Math.round(rect.width * rect.height),
        visible: isVisible(video, rect),
        paused: video.paused,
        muted: video.muted,
        currentSrc: video.currentSrc || video.src || null,
        live: video.duration === Infinity,
        readyState: video.readyState,
      };
    }

    stats() {
      const video = this.video;
      const rect = video.getBoundingClientRect();
      const quality = typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality() : null;

      const total = quality
        ? quality.totalVideoFrames
        : Number.isFinite(video.webkitDecodedFrameCount)
          ? video.webkitDecodedFrameCount
          : null;
      const dropped = quality
        ? quality.droppedVideoFrames
        : Number.isFinite(video.webkitDroppedFrameCount)
          ? video.webkitDroppedFrameCount
          : null;
      const corrupted = quality && Number.isFinite(quality.corruptedVideoFrames) ? quality.corruptedVideoFrames : null;

      // Recent drop rate matters far more than the session average during a
      // live event, so report both.
      const decodedFps = this._qualityFps(quality);
      let recentDropRate = null;
      if (this.dropSamples.length >= 2) {
        const first = this.dropSamples[0];
        const last = this.dropSamples[this.dropSamples.length - 1];
        const dTotal = last.total - first.total;
        const dDropped = last.dropped - first.dropped;
        if (dTotal > 0) recentDropRate = dDropped / dTotal;
      }

      // Prefer created-frames-over-media-time; it is the only estimator that
      // stays correct while frames are being dropped.
      const presentedFps = this.rvfcSeenFrame ? this._rvfcFps() : null;
      const fps = decodedFps !== null ? decodedFps : presentedFps;
      const bufferAhead = this._bufferAhead();
      const bitrates = this._measuredBitrates();

      // A MediaStream-backed element cannot be MSE-backed, which lets the
      // content script avoid attributing another player's codecs to it.
      let srcObjectKind = null;
      try {
        const srcObject = video.srcObject;
        if (srcObject) {
          srcObjectKind = typeof MediaStream !== 'undefined' && srcObject instanceof MediaStream ? 'MediaStream' : 'other';
        }
      } catch {
        /* some frameworks define a throwing srcObject getter */
      }

      const seekable = video.seekable;
      let liveEdgeDistance = null;
      if (seekable && seekable.length > 0 && video.duration === Infinity) {
        liveEdgeDistance = Math.max(0, seekable.end(seekable.length - 1) - video.currentTime);
      }

      return {
        id: this.id,
        element: describeElement(video),

        // Video (PRD §10, §11)
        videoWidth: video.videoWidth || null,
        videoHeight: video.videoHeight || null,
        renderedWidth: rect.width || null,
        renderedHeight: rect.height || null,
        devicePixelRatio: window.devicePixelRatio || 1,
        fps,
        fpsMethod: decodedFps !== null ? 'decoded frames / media time' : presentedFps !== null ? 'requestVideoFrameCallback' : null,
        presentedPerSecond: this._presentedPerSecond(),

        // Playback (PRD §12–§14)
        state: this._playbackState(bufferAhead),
        paused: video.paused,
        ended: video.ended,
        seeking: video.seeking,
        playbackRate: video.playbackRate,
        defaultPlaybackRate: video.defaultPlaybackRate,
        currentTime: video.currentTime,
        duration: video.duration,
        live: video.duration === Infinity,
        liveEdgeDistance,
        readyState: video.readyState,
        readyStateName: READY_STATES[video.readyState] || String(video.readyState),
        networkState: video.networkState,
        networkStateName: NETWORK_STATES[video.networkState] || String(video.networkState),
        muted: video.muted,
        volume: video.volume,
        pictureInPicture: document.pictureInPictureElement === video,
        fullscreen: isInFullscreen(video),

        // Frames (PRD §16)
        totalFrames: total,
        droppedFrames: dropped,
        corruptedFrames: corrupted,
        dropRate: total && total > 0 && dropped !== null ? dropped / total : null,
        recentDropRate,

        // Buffer (PRD §15)
        bufferAhead,
        bufferBehind: this._bufferBehind(),
        bufferedRanges: this._bufferedRanges(),

        // Source
        currentSrc: video.currentSrc || video.src || null,
        usesBlobUrl: /^blob:/i.test(video.currentSrc || video.src || ''),
        srcObjectKind,
        measuredVideoBitrate: bitrates.video,
        measuredAudioBitrate: bitrates.audio,
        decodedVideoBytes: Number.isFinite(video.webkitVideoDecodedByteCount) ? video.webkitVideoDecodedByteCount : null,
        decodedAudioBytes: Number.isFinite(video.webkitAudioDecodedByteCount) ? video.webkitAudioDecodedByteCount : null,

        // QoE (PRD §31, §32)
        startupMs: this.startupMs,
        // On the same clock as Resource Timing, so the startup breakdown can do
        // exact arithmetic against request timings rather than correlate them.
        firstFrameAtMs: this.firstFrameAt,
        startupUnavailableReason: this.startupMs === null ? (this.attachedMidPlayback ? 'attached mid-playback' : 'waiting for first frame') : null,
        rebufferCount: this.rebuffer.count,
        rebufferTotalMs: this.rebuffer.totalMs,
        rebufferLastMs: this.rebuffer.lastMs,
        rebuffering: this.rebuffer.startedAt !== null,

        tracks: this._tracks(),

        // History
        qualityChanges: this.qualityChanges.slice(-MAX_QUALITY_CHANGES),
        events: this.events.slice(-MAX_EVENTS),
        error: this.lastError,
        encryptedInitDataTypes: this.encryptedInitDataTypes.slice(),
      };
    }

    _playbackState(bufferAhead) {
      const video = this.video;
      if (video.error) return 'Error';
      if (video.ended) return 'Ended';
      if (video.seeking) return 'Seeking';
      if (this.rebuffer.startedAt !== null) return 'Buffering';
      if (video.paused) return this.hasPlayed ? 'Paused' : 'Not started';
      if (video.readyState < 3) return 'Buffering';
      if (bufferAhead !== null && bufferAhead < 0.05 && video.readyState < 4) return 'Buffering';
      return 'Playing';
    }
  }

  // ---------------------------------------------------------------------------
  // Element helpers
  // ---------------------------------------------------------------------------

  function describeElement(el) {
    let label = el.tagName.toLowerCase();
    if (el.id) label += `#${el.id}`;
    else if (el.className && typeof el.className === 'string') {
      const first = el.className.trim().split(/\s+/)[0];
      if (first) label += `.${first}`;
    }
    return label;
  }

  function isVisible(el, rect) {
    const box = rect || el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    // Off-screen elements count as not visible for auto-selection purposes.
    return box.bottom > 0 && box.right > 0 && box.top < window.innerHeight && box.left < window.innerWidth;
  }

  function isInFullscreen(el) {
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    if (!fs) return false;
    return fs === el || (fs.contains && fs.contains(el));
  }

  VPI.VideoMonitor = VideoMonitor;
  VPI.elementHelpers = { describeElement, isVisible, isInFullscreen };
})();
