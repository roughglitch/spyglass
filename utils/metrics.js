/**
 * Metric derivation: quality labelling, codec naming, CDN identification and
 * throughput/bitrate estimation. Pure functions only — no DOM, no state.
 */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  if (VPI.metrics) return;

  // ---------------------------------------------------------------------------
  // Quality labels (PRD §28)
  // ---------------------------------------------------------------------------

  /** Map a decoded height to the nearest standard tier, or null if unknown. */
  function resolutionTier(width, height) {
    if (!width || !height) return null;
    // Tiers are keyed on height but sanity-checked against width so that, e.g.,
    // a 1920x800 scope-ratio master is still reported as 1080-class.
    const tiers = [
      { h: 4320, label: '4320p', friendly: '8K' },
      { h: 2160, label: '2160p', friendly: 'UHD' },
      { h: 1440, label: '1440p', friendly: 'QHD' },
      { h: 1080, label: '1080p', friendly: 'FHD' },
      { h: 900, label: '900p', friendly: 'HD+' },
      { h: 720, label: '720p', friendly: 'HD' },
      { h: 576, label: '576p', friendly: 'SD' },
      { h: 540, label: '540p', friendly: 'SD' },
      { h: 480, label: '480p', friendly: 'SD' },
      { h: 432, label: '432p', friendly: 'SD' },
      { h: 360, label: '360p', friendly: 'LD' },
      { h: 288, label: '288p', friendly: 'LD' },
      { h: 270, label: '270p', friendly: 'LD' },
      { h: 240, label: '240p', friendly: 'LD' },
      { h: 144, label: '144p', friendly: 'LD' },
    ];
    // Anamorphic / letterboxed content: use the larger of real height and the
    // height a 16:9 frame of this width would have.
    const effective = Math.max(height, Math.round((width * 9) / 16));
    let best = tiers[tiers.length - 1];
    let bestDelta = Infinity;
    for (const t of tiers) {
      const delta = Math.abs(effective - t.h) / t.h;
      if (delta < bestDelta) {
        bestDelta = delta;
        best = t;
      }
    }
    // Refuse to label wildly non-standard sizes rather than guessing.
    return bestDelta > 0.25 ? null : best;
  }

  /** Snap a measured FPS to a broadcast rate when it is close enough. */
  function nominalFps(fps) {
    if (!Number.isFinite(fps) || fps <= 0) return null;
    const standards = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 120];
    for (const s of standards) {
      if (Math.abs(fps - s) / s < 0.04) return Math.round(s);
    }
    return Math.round(fps);
  }

  /** "1080p50" / "2160p" / null. Prominent field per PRD §28. */
  function qualityLabel(width, height, fps) {
    const tier = resolutionTier(width, height);
    if (!tier) return null;
    const nom = nominalFps(fps);
    // Below ~5 fps the measurement is a stalling/startup artefact rather than a
    // real broadcast rate; "1080p1" would be misleading, so omit the suffix and
    // let the FPS row show the raw number.
    return nom && nom >= 5 ? `${tier.label}${nom}` : tier.label;
  }

  // ---------------------------------------------------------------------------
  // Codec naming (PRD §18) — from RFC 6381 codec strings.
  // ---------------------------------------------------------------------------

  function describeVideoCodec(codecString) {
    if (!codecString) return null;
    const c = codecString.toLowerCase().trim();
    if (c.startsWith('avc1') || c.startsWith('avc3')) return 'H.264 / AVC';
    if (c.startsWith('hev1') || c.startsWith('hvc1')) return 'H.265 / HEVC';
    if (c.startsWith('vvc1') || c.startsWith('vvi1')) return 'H.266 / VVC';
    if (c.startsWith('av01')) return 'AV1';
    if (c.startsWith('vp09') || c === 'vp9' || c.startsWith('vp9')) return 'VP9';
    if (c.startsWith('vp08') || c === 'vp8') return 'VP8';
    if (c.startsWith('dvh') || c.startsWith('dva')) return 'Dolby Vision';
    if (c.startsWith('mp4v')) return 'MPEG-4 Visual';
    if (c.startsWith('theora')) return 'Theora';
    return null;
  }

  function describeAudioCodec(codecString) {
    if (!codecString) return null;
    const c = codecString.toLowerCase().trim();
    if (c.startsWith('mp4a.40.2') || c.startsWith('mp4a.40.02')) return 'AAC-LC';
    if (c.startsWith('mp4a.40.5') || c.startsWith('mp4a.40.29')) return 'HE-AAC';
    if (c.startsWith('mp4a.a5') || c.startsWith('ac-3')) return 'Dolby Digital (AC-3)';
    if (c.startsWith('mp4a.a6') || c.startsWith('ec-3')) return 'Dolby Digital Plus (E-AC-3)';
    if (c.startsWith('mp4a.40')) return 'AAC';
    if (c.startsWith('mp4a')) return 'MPEG-4 Audio';
    if (c.startsWith('opus')) return 'Opus';
    if (c.startsWith('vorbis')) return 'Vorbis';
    if (c.startsWith('flac')) return 'FLAC';
    if (c.startsWith('mp3') || c === 'mp4a.69' || c === 'mp4a.6b') return 'MP3';
    if (c.startsWith('ac-4')) return 'Dolby AC-4';
    return null;
  }

  /** Profile/level detail from an AVC or HEVC codec string, where decodable. */
  function codecProfile(codecString) {
    if (!codecString) return null;
    const c = codecString.toLowerCase();
    const avc = /^avc[13]\.([0-9a-f]{6})$/.exec(c);
    if (avc) {
      const profileIdc = parseInt(avc[1].slice(0, 2), 16);
      const levelIdc = parseInt(avc[1].slice(4, 6), 16);
      const profiles = { 66: 'Baseline', 77: 'Main', 88: 'Extended', 100: 'High', 110: 'High 10', 122: 'High 4:2:2', 244: 'High 4:4:4' };
      const profile = profiles[profileIdc];
      const level = Number.isFinite(levelIdc) ? (levelIdc / 10).toFixed(1) : null;
      if (profile && level) return `${profile} @ L${level}`;
    }
    const hevc = /^(hev1|hvc1)\.([12])\./.exec(c);
    if (hevc) return hevc[2] === '2' ? 'Main 10' : 'Main';
    return null;
  }

  /** Split a `video/mp4; codecs="avc1.640028,mp4a.40.2"` mime into parts. */
  function parseMimeCodecs(mimeType) {
    const out = { container: null, video: null, audio: null, raw: mimeType || null };
    if (!mimeType) return out;
    const m = /^([a-z]+\/[a-z0-9.+-]+)/i.exec(mimeType);
    if (m) out.container = m[1];
    const codecsMatch = /codecs\s*=\s*"?([^";]+)"?/i.exec(mimeType);
    if (!codecsMatch) return out;
    for (const codec of codecsMatch[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      if (describeVideoCodec(codec) && !out.video) out.video = codec;
      else if (describeAudioCodec(codec) && !out.audio) out.audio = codec;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Colour / dynamic range from codec strings (ITU-T H.273 "CICP" values)
  //
  // VP9 and AV1 codec strings carry colour primaries, transfer characteristics,
  // matrix coefficients, bit depth and range. That makes HDR provable rather
  // than inferred: transfer 16 is PQ (HDR10) and 18 is HLG. AVC/HEVC strings
  // carry no colour information, so only bit depth can be read from those.
  // ---------------------------------------------------------------------------

  const COLOUR_PRIMARIES = {
    1: 'BT.709', 4: 'BT.470M', 5: 'BT.601 (PAL)', 6: 'BT.601 (NTSC)', 7: 'SMPTE 240M',
    8: 'Film', 9: 'BT.2020', 10: 'XYZ', 11: 'DCI-P3', 12: 'Display P3', 22: 'EBU 3213-E',
  };

  const TRANSFER_CHARACTERISTICS = {
    1: 'BT.709', 4: 'Gamma 2.2', 5: 'Gamma 2.8', 6: 'BT.601', 7: 'SMPTE 240M', 8: 'Linear',
    9: 'Log 100:1', 10: 'Log 316:1', 11: 'IEC 61966-2-4', 12: 'BT.1361', 13: 'sRGB',
    14: 'BT.2020 (10-bit)', 15: 'BT.2020 (12-bit)', 16: 'PQ (SMPTE ST 2084)',
    17: 'SMPTE ST 428', 18: 'HLG (ARIB STD-B67)',
  };

  const MATRIX_COEFFICIENTS = {
    0: 'Identity', 1: 'BT.709', 4: 'FCC', 5: 'BT.601 (PAL)', 6: 'BT.601 (NTSC)',
    7: 'SMPTE 240M', 9: 'BT.2020 non-constant', 10: 'BT.2020 constant', 14: 'ICtCp',
  };

  const VP9_CHROMA = { 0: '4:2:0 (vertical)', 1: '4:2:0 (colocated)', 2: '4:2:2', 3: '4:4:4' };
  const AV1_CHROMA = { '110': '4:2:0', '100': '4:2:2', '000': '4:4:4' };

  const toInt = (value) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : null;
  };

  /** Dynamic range implied by the transfer function, per H.273. */
  function dynamicRangeFromTransfer(transfer) {
    if (transfer === 16) return 'HDR10 (PQ)';
    if (transfer === 18) return 'HLG';
    if (transfer === null || transfer === undefined) return null;
    return 'SDR';
  }

  /**
   * Decode whatever colour information a codec string carries.
   * @returns {null | {bitDepth, chroma, primaries, transfer, matrix, range, dynamicRange, source}}
   */
  function describeColor(codecString) {
    if (!codecString) return null;
    const c = String(codecString).toLowerCase().trim();
    const parts = c.split('.');

    // Dolby Vision is declared by the codec fourcc itself.
    if (c.startsWith('dvh') || c.startsWith('dva')) {
      return { bitDepth: 10, chroma: null, primaries: 'BT.2020', transfer: 'Dolby Vision', matrix: null, range: null, dynamicRange: 'Dolby Vision', source: 'codec fourcc' };
    }

    // vp09.PP.LL.DD[.CC.cp.tc.mc.FF]
    if (c.startsWith('vp09') && parts.length >= 4) {
      const cp = parts.length > 5 ? toInt(parts[5]) : null;
      const tc = parts.length > 6 ? toInt(parts[6]) : null;
      const mc = parts.length > 7 ? toInt(parts[7]) : null;
      const fr = parts.length > 8 ? toInt(parts[8]) : null;
      return {
        bitDepth: toInt(parts[3]),
        chroma: parts.length > 4 ? VP9_CHROMA[toInt(parts[4])] || null : null,
        primaries: cp === null ? null : COLOUR_PRIMARIES[cp] || `CICP ${cp}`,
        transfer: tc === null ? null : TRANSFER_CHARACTERISTICS[tc] || `CICP ${tc}`,
        matrix: mc === null ? null : MATRIX_COEFFICIENTS[mc] || `CICP ${mc}`,
        range: fr === null ? null : fr === 1 ? 'Full' : 'Limited',
        // A VP9 string without the optional colour fields defaults to BT.709 SDR.
        dynamicRange: dynamicRangeFromTransfer(tc === null ? 1 : tc),
        source: 'VP9 codec string',
      };
    }

    // av01.P.LLT.DD[.M.CCC.cp.tc.mc.F]
    if (c.startsWith('av01') && parts.length >= 4) {
      const cp = parts.length > 6 ? toInt(parts[6]) : null;
      const tc = parts.length > 7 ? toInt(parts[7]) : null;
      const mc = parts.length > 8 ? toInt(parts[8]) : null;
      const fr = parts.length > 9 ? toInt(parts[9]) : null;
      return {
        bitDepth: toInt(parts[3]),
        chroma: parts.length > 5 ? AV1_CHROMA[parts[5]] || null : null,
        primaries: cp === null ? null : COLOUR_PRIMARIES[cp] || `CICP ${cp}`,
        transfer: tc === null ? null : TRANSFER_CHARACTERISTICS[tc] || `CICP ${tc}`,
        matrix: mc === null ? null : MATRIX_COEFFICIENTS[mc] || `CICP ${mc}`,
        range: fr === null ? null : fr === 1 ? 'Full' : 'Limited',
        dynamicRange: dynamicRangeFromTransfer(tc === null ? 1 : tc),
        source: 'AV1 codec string',
      };
    }

    // HEVC/AVC carry no colour signalling; bit depth follows from the profile.
    const hevc = /^(hev1|hvc1)\.([12])\./.exec(c);
    if (hevc) {
      return { bitDepth: hevc[2] === '2' ? 10 : 8, chroma: null, primaries: null, transfer: null, matrix: null, range: null, dynamicRange: null, source: 'HEVC profile' };
    }
    const avc = /^avc[13]\.([0-9a-f]{6})$/.exec(c);
    if (avc) {
      const profileIdc = parseInt(avc[1].slice(0, 2), 16);
      return { bitDepth: profileIdc === 110 || profileIdc === 122 || profileIdc === 244 ? 10 : 8, chroma: null, primaries: null, transfer: null, matrix: null, range: null, dynamicRange: null, source: 'AVC profile' };
    }
    return null;
  }

  /** HLS VIDEO-RANGE / DASH signalling to a dynamic-range label. */
  function dynamicRangeFromVideoRange(videoRange) {
    if (!videoRange) return null;
    const v = String(videoRange).toUpperCase();
    if (v === 'PQ') return 'HDR10 (PQ)';
    if (v === 'HLG') return 'HLG';
    if (v === 'SDR') return 'SDR';
    return videoRange;
  }

  /**
   * The rung a player *should* be on for the size it is actually drawn at
   * (PRD-adjacent: YouTube's "Optimal Res"). Returns the smallest rung that
   * covers the physical pixel box, or the largest available when none does.
   */
  function optimalRung(entries, physicalWidth, physicalHeight) {
    const candidates = (entries || []).filter((e) => e.height);
    if (!candidates.length || !physicalHeight) return null;
    const sorted = candidates.slice().sort((a, b) => a.height - b.height || (a.bandwidth || 0) - (b.bandwidth || 0));
    // Allow a pixel of slack so a 1079.5px box does not demand the next rung up.
    const covers = sorted.find((e) => e.height >= physicalHeight - 1 && (!e.width || !physicalWidth || e.width >= physicalWidth - 1));
    return covers || sorted[sorted.length - 1];
  }

  /** HDR signalling that can be read from a codec string alone. */
  function hdrFromCodec(codecString) {
    if (!codecString) return null;
    const c = codecString.toLowerCase();
    if (c.startsWith('dvh') || c.startsWith('dva')) return 'Dolby Vision';
    // hvc1.2.* == Main 10, a prerequisite for HDR10 but not proof of it.
    if (/^(hev1|hvc1)\.2\./.test(c)) return 'HEVC Main 10 (HDR capable)';
    return null;
  }

  // ---------------------------------------------------------------------------
  // CDN identification (PRD §23)
  // ---------------------------------------------------------------------------

  const CDN_HOST_PATTERNS = [
    [/(^|\.)cloudfront\.net$/, 'Amazon CloudFront'],
    [/(^|\.)(akamaized|akamaihd|akamai|akamaiedge|edgesuite|edgekey|akamaistream)\.net$/, 'Akamai'],
    [/(^|\.)akamaized-staging\.net$/, 'Akamai'],
    [/(^|\.)(cloudflare|cloudflarestream)\.(net|com)$/, 'Cloudflare'],
    [/(^|\.)cdn\.cloudflare\.net$/, 'Cloudflare'],
    [/(^|\.)(fastly|fastlylb)\.net$/, 'Fastly'],
    [/(^|\.)(edgecastcdn|edgio|llnwd|footprint)\.net$/, 'Edgio'],
    [/(^|\.)(azureedge|azurefd|msecnd)\.net$/, 'Microsoft Azure CDN'],
    [/(^|\.)googlevideo\.com$/, 'Google'],
    [/(^|\.)(gstatic|googleapis|ggpht)\.com$/, 'Google'],
    [/(^|\.)(myqcloud|qcloudcdn|tcdn)\.(com|qq\.com)$/, 'Tencent Cloud'],
    [/(^|\.)(alicdn|aliyuncs|kunlun\w*)\.com$/, 'Alibaba Cloud'],
    [/(^|\.)(huaweicloud|hwcdn|dbankcdn)\.(com|net)$/, 'Huawei Cloud'],
    [/(^|\.)(cdn77|cdn77-storage)\.(org|com|net)$/, 'CDN77'],
    [/(^|\.)b-cdn\.net$/, 'Bunny CDN'],
    [/(^|\.)(kxcdn|keycdn)\.com$/, 'KeyCDN'],
    [/(^|\.)(stackpathcdn|netdna-cdn|netdna-ssl)\.com$/, 'StackPath'],
    [/(^|\.)lswcdn\.net$/, 'Leaseweb'],
    [/(^|\.)(vimeocdn)\.com$/, 'Vimeo (Akamai/Fastly)'],
    [/(^|\.)ttvnw\.net$/, 'Twitch'],
    [/(^|\.)(vzwcdn|verizondigitalmedia)\.com$/, 'Verizon Media'],
    [/(^|\.)(oraclecloud|oci)\.com$/, 'Oracle Cloud'],
    [/(^|\.)(gcorelabs|gcdn)\.co$/, 'Gcore'],
    [/(^|\.)(broadpeak|bpk-io)\.(io|com)$/, 'Broadpeak'],
    [/(^|\.)velocix\.(net|com)$/, 'Nokia Velocix'],
    [/(^|\.)lumen(cdn)?\.com$/, 'Lumen'],
  ];

  /** Response-header fingerprints, which are stronger evidence than hostnames. */
  const CDN_HEADER_RULES = [
    [(h) => h['x-amz-cf-id'] || h['x-amz-cf-pop'], 'Amazon CloudFront'],
    [(h) => h['cf-ray'] || /cloudflare/i.test(h.server || ''), 'Cloudflare'],
    [(h) => /akamai/i.test(h.server || '') || h['x-akamai-request-id'] || h['akamai-grn'] || h['x-akamai-staging'], 'Akamai'],
    [(h) => /^fastly/i.test(h['x-served-by'] || '') || h['fastly-io-info'] || h['x-fastly-request-id'], 'Fastly'],
    [(h) => /ecacc|ecs|ecd/i.test(h.server || '') && h['x-ec-custom-error'] !== undefined, 'Edgio'],
    [(h) => /bunnycdn/i.test(h.server || '') || h['cdn-pullzone'], 'Bunny CDN'],
    [(h) => h['x-azure-ref'] || h['x-ms-ref'] || h['x-cache-info'] && /azure/i.test(h.server || ''), 'Microsoft Azure CDN'],
    [(h) => h['x-nws-log-uuid'] || /tengine|tcdn/i.test(h.server || ''), 'Tencent Cloud'],
    [(h) => h['x-swift-savetime'] || h['eagleid'], 'Alibaba Cloud'],
    [(h) => h['x-hcs-request-id'] || h['x-ccdn-cachestatus'], 'Huawei Cloud'],
    [(h) => h['x-77-'] !== undefined || /cdn77/i.test(h.server || ''), 'CDN77'],
    [(h) => h['x-gcore-request-id'], 'Gcore'],
    [(h) => h['x-broadpeak-node'] || h['x-bpk'], 'Broadpeak'],
  ];

  /**
   * Identify the delivery CDN. Header evidence wins over hostname patterns; the
   * `x-cdn` / `via` headers are used as a last resort before giving up.
   */
  function identifyCdn(hostname, headers) {
    const h = headers || {};
    for (const [test, name] of CDN_HEADER_RULES) {
      try {
        if (test(h)) return { provider: name, evidence: 'response headers' };
      } catch {
        /* a malformed header set should never break detection */
      }
    }
    if (hostname) {
      for (const [pattern, name] of CDN_HOST_PATTERNS) {
        if (pattern.test(hostname)) return { provider: name, evidence: 'hostname' };
      }
    }
    if (h['x-cdn']) return { provider: String(h['x-cdn']), evidence: 'x-cdn header' };
    if (h.via && /\b(varnish|squid|cloudfront|cache)\b/i.test(h.via)) {
      return { provider: `Cache: ${h.via.split(',')[0].trim()}`, evidence: 'via header' };
    }
    return { provider: null, evidence: null };
  }

  // ---------------------------------------------------------------------------
  // Media request classification (PRD §20, §22)
  // ---------------------------------------------------------------------------

  const EXT_KINDS = [
    [/\.m3u8(\?|$)/i, 'hls-manifest'],
    [/\.mpd(\?|$)/i, 'dash-manifest'],
    [/\.(ism|isml)\/(manifest|quality)/i, 'smooth-manifest'],
    [/\.m4s(\?|$)/i, 'segment'],
    [/\.(ts|tsa|tsv)(\?|$)/i, 'segment'],
    [/\.(cmfv|cmfa|cmft)(\?|$)/i, 'segment'],
    // A numbered seg/chunk/fragment name outranks the container extension, so
    // CMAF segments delivered as .mp4 are not mistaken for progressive files.
    // The digit requirement keeps names like "segment-highlights.mp4" out.
    [/(seg|segment|chunk|frag|fragment)[-_]?\d+/i, 'segment'],
    // googlevideo /videoplayback carries no extension and is always fed to MSE
    // in segments (byte ranges for VOD, &sq= for live), never played whole.
    [/\/videoplayback[?/]/i, 'segment'],
    [/\.(mp4|m4v|m4a|mp4a|mov)(\?|$)/i, 'media-file'],
    [/\.(webm|weba)(\?|$)/i, 'media-file'],
    [/\.(aac|mp3|ogg|opus|flac|wav)(\?|$)/i, 'media-file'],
    [/\.(vtt|srt|ttml|dfxp)(\?|$)/i, 'text-track'],
  ];

  /** Content types that identify a resource on their own. */
  const MIME_KINDS_STRONG = [
    [/application\/(vnd\.apple\.mpegurl|x-mpegurl)/i, 'hls-manifest'],
    [/application\/dash\+xml/i, 'dash-manifest'],
    [/video\/mp2t/i, 'segment'],
    [/video\/iso\.segment/i, 'segment'],
    [/text\/vtt/i, 'text-track'],
  ];

  /**
   * Generic media types. These only say "this is video/audio", not whether it is
   * a segment or a whole file, so the URL gets to answer first.
   */
  const MIME_KINDS_GENERIC = [
    [/^video\//i, 'media-file'],
    [/^audio\//i, 'media-file'],
  ];

  /**
   * Classify a request as media-related. Returns null for anything we are not
   * confident about, so the network panel stays free of page noise.
   */
  function classifyMediaRequest(url, contentType, resourceType) {
    if (!url) return null;

    if (contentType) {
      for (const [pattern, kind] of MIME_KINDS_STRONG) {
        if (pattern.test(contentType)) return kind;
      }
    }

    let path = url;
    try {
      path = new URL(url, 'https://x.invalid').pathname + (url.includes('?') ? '?' : '');
    } catch {
      /* keep the raw string */
    }
    for (const [pattern, kind] of EXT_KINDS) {
      if (pattern.test(path) || pattern.test(url)) return kind;
    }

    if (contentType) {
      for (const [pattern, kind] of MIME_KINDS_GENERIC) {
        if (pattern.test(contentType)) return kind;
      }
    }
    // Chrome's own "media" resource type is trustworthy on its own.
    if (resourceType === 'media') return 'media-file';
    return null;
  }

  const isManifest = (kind) => kind === 'hls-manifest' || kind === 'dash-manifest' || kind === 'smooth-manifest';
  const isSegment = (kind) => kind === 'segment' || kind === 'media-file';

  /** Protocol label from the set of request kinds seen so far. */
  function protocolFromRequests(kinds) {
    if (kinds.has('hls-manifest')) return 'HLS';
    if (kinds.has('dash-manifest')) return 'MPEG-DASH';
    if (kinds.has('smooth-manifest')) return 'Smooth Streaming';
    if (kinds.has('segment')) return 'Segmented (unidentified)';
    if (kinds.has('media-file')) return 'Progressive media file';
    return null;
  }

  // ---------------------------------------------------------------------------
  // Throughput / bitrate (PRD §24, §25)
  // ---------------------------------------------------------------------------

  /**
   * Rolling throughput across the most recent completed segment downloads.
   * Only samples with both a byte count and a download duration are usable, so
   * this returns null rather than a misleading number on cross-origin
   * responses that expose neither.
   */
  function estimateThroughput(requests, window = 5) {
    const usable = [];
    for (let i = requests.length - 1; i >= 0 && usable.length < window; i -= 1) {
      const r = requests[i];
      if (!isSegment(r.kind)) continue;
      // A cache hit says nothing about network capacity.
      if (r.fromCache) continue;
      if (!r.bytes || !r.durationMs || r.durationMs <= 0) continue;
      usable.push(r);
    }
    if (!usable.length) return null;
    const totalBytes = usable.reduce((a, r) => a + r.bytes, 0);
    const totalMs = usable.reduce((a, r) => a + r.durationMs, 0);
    if (totalMs <= 0) return null;
    return { bps: (totalBytes * 8) / (totalMs / 1000), samples: usable.length };
  }

  /**
   * Estimate the playing representation's bitrate from segment size and segment
   * media duration. Marked approximate by the caller.
   */
  function estimateSegmentBitrate(requests, segmentDurationSec, window = 5) {
    if (!segmentDurationSec || segmentDurationSec <= 0) return null;
    const usable = [];
    for (let i = requests.length - 1; i >= 0 && usable.length < window; i -= 1) {
      const r = requests[i];
      if (r.kind !== 'segment' || !r.bytes) continue;
      usable.push(r);
    }
    if (!usable.length) return null;
    const avgBytes = usable.reduce((a, r) => a + r.bytes, 0) / usable.length;
    return { bps: (avgBytes * 8) / segmentDurationSec, samples: usable.length };
  }

  VPI.metrics = {
    resolutionTier,
    nominalFps,
    qualityLabel,
    describeVideoCodec,
    describeAudioCodec,
    codecProfile,
    parseMimeCodecs,
    hdrFromCodec,
    describeColor,
    dynamicRangeFromVideoRange,
    optimalRung,
    identifyCdn,
    classifyMediaRequest,
    isManifest,
    isSegment,
    protocolFromRequests,
    estimateThroughput,
    estimateSegmentBitrate,
  };
})();
