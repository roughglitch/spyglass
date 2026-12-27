/**
 * Media request monitor (PRD §22–§24).
 *
 * Observes requests with chrome.webRequest in read-only mode. Nothing is
 * blocked, redirected or modified — the extension has no blocking permission
 * and MV3 could not grant one for this purpose anyway.
 *
 * webRequest reports no transfer size, so byte counts come from the
 * Content-Length response header. Response headers also give the most reliable
 * CDN fingerprint available (PRD §23).
 */

// utils/metrics.js is a classic script that publishes a `VPI` namespace on
// globalThis; importing it for side effects keeps request classification
// identical between the service worker and the content script.
import '../utils/metrics.js';

const { classifyMediaRequest, identifyCdn, isSegment, isManifest } = globalThis.VPI.metrics;

/** Request types that can plausibly carry media. */
const WATCHED_TYPES = ['media', 'xmlhttprequest', 'other', 'object'];

const MAX_REQUESTS_PER_TAB = 250;
const MAX_PENDING_PER_TAB = 400;
const MAX_TABS = 40;

/** Response headers worth keeping, for CDN identification and sizing. */
const HEADERS_OF_INTEREST = new Set([
  'content-length',
  'content-type',
  'server',
  'via',
  'x-cache',
  'x-cdn',
  'cf-ray',
  'x-amz-cf-id',
  'x-amz-cf-pop',
  'x-akamai-request-id',
  'akamai-grn',
  'x-akamai-staging',
  'x-served-by',
  'x-fastly-request-id',
  'fastly-io-info',
  'x-timer',
  'cdn-pullzone',
  'x-azure-ref',
  'x-ms-ref',
  'x-nws-log-uuid',
  'x-swift-savetime',
  'eagleid',
  'x-hcs-request-id',
  'x-ccdn-cachestatus',
  'x-gcore-request-id',
  'x-broadpeak-node',
  'x-ec-custom-error',
  'age',
]);

class TabRecord {
  constructor() {
    this.requests = [];
    this.pending = new Map();
    this.kinds = new Set();
    this.counts = { total: 0, segments: 0, manifests: 0, errors: 0 };
    this.cdn = null;
    this.seq = 0;
    this.resetAt = Date.now();
    this.generation = 1;
  }
}

export class RequestMonitor {
  constructor(onChange) {
    /** @type {Map<number, TabRecord>} */
    this.tabs = new Map();
    this.onChange = onChange || (() => {});
  }

  register() {
    const filter = { urls: ['<all_urls>'], types: WATCHED_TYPES.concat(['main_frame']) };

    chrome.webRequest.onBeforeRequest.addListener((details) => this.handleBeforeRequest(details), filter);
    // Headers arrive before the body, which is where in-flight size comes from.
    chrome.webRequest.onHeadersReceived.addListener((details) => this.handleHeadersReceived(details), { urls: ['<all_urls>'], types: WATCHED_TYPES }, ['responseHeaders']);
    chrome.webRequest.onCompleted.addListener((details) => this.handleCompleted(details), { urls: ['<all_urls>'], types: WATCHED_TYPES }, ['responseHeaders']);
    chrome.webRequest.onErrorOccurred.addListener((details) => this.handleError(details), { urls: ['<all_urls>'], types: WATCHED_TYPES });
  }

  // ---------------------------------------------------------------------------
  // Store
  // ---------------------------------------------------------------------------

  record(tabId, create = true) {
    if (tabId == null || tabId < 0) return null;
    let record = this.tabs.get(tabId);
    if (!record && create) {
      record = new TabRecord();
      this.tabs.set(tabId, record);
      // Bound memory if many tabs play media in one session.
      if (this.tabs.size > MAX_TABS) {
        const oldest = Array.from(this.tabs.entries()).sort((a, b) => a[1].resetAt - b[1].resetAt)[0];
        if (oldest) this.tabs.delete(oldest[0]);
      }
    }
    return record || null;
  }

  resetTab(tabId) {
    const record = this.tabs.get(tabId);
    if (!record) return;
    const generation = record.generation + 1;
    const fresh = new TabRecord();
    fresh.generation = generation;
    this.tabs.set(tabId, fresh);
    this.onChange(tabId, { reset: true });
  }

  dropTab(tabId) {
    this.tabs.delete(tabId);
  }

  // ---------------------------------------------------------------------------
  // Listeners
  // ---------------------------------------------------------------------------

  handleBeforeRequest(details) {
    if (details.tabId == null || details.tabId < 0) return;

    // A top-level navigation starts a new session for that tab.
    if (details.type === 'main_frame' && details.frameId === 0) {
      this.resetTab(details.tabId);
      return;
    }
    if (!WATCHED_TYPES.includes(details.type)) return;

    const record = this.record(details.tabId);
    if (!record) return;
    if (record.pending.size > MAX_PENDING_PER_TAB) record.pending.clear();
    record.pending.set(details.requestId, {
      url: details.url,
      startedAt: details.timeStamp,
      frameId: details.frameId,
      type: details.type,
    });
  }

  /**
   * Once headers are in we know whether a pending request is media and how big
   * it claims to be, which is what "network activity" reports: bytes announced
   * but not yet delivered.
   */
  handleHeadersReceived(details) {
    const record = this.record(details.tabId, false);
    if (!record) return;
    const pending = record.pending.get(details.requestId);
    if (!pending) return;

    const headers = flattenHeaders(details.responseHeaders);
    const kind = classifyMediaRequest(details.url, headers['content-type'], details.type);
    if (!kind) {
      // Not media after all — stop tracking it.
      record.pending.delete(details.requestId);
      return;
    }
    pending.kind = kind;
    pending.bytes = Number(headers['content-length']) || null;
    this.onChange(details.tabId, { inFlight: true });
  }

  handleCompleted(details) {
    const record = this.record(details.tabId, false);
    if (!record) return;
    const pending = record.pending.get(details.requestId);
    record.pending.delete(details.requestId);

    const headers = flattenHeaders(details.responseHeaders);
    const kind = classifyMediaRequest(details.url, headers['content-type'], details.type);
    if (!kind) return;

    const startedAt = pending ? pending.startedAt : details.timeStamp;
    const durationMs = pending ? Math.max(0, details.timeStamp - pending.startedAt) : null;
    const bytes = Number(headers['content-length']) || null;
    const host = hostOf(details.url);

    const entry = {
      url: details.url,
      host,
      kind,
      frameId: details.frameId,
      type: details.type,
      startedAt,
      durationMs,
      bytes,
      status: details.statusCode,
      mime: headers['content-type'] || null,
      fromCache: !!details.fromCache,
    };

    record.requests.push(entry);
    if (record.requests.length > MAX_REQUESTS_PER_TAB) {
      record.requests.splice(0, record.requests.length - MAX_REQUESTS_PER_TAB);
    }
    record.seq += 1;
    record.kinds.add(kind);
    record.counts.total += 1;
    if (isSegment(kind)) record.counts.segments += 1;
    if (isManifest(kind)) record.counts.manifests += 1;
    if (details.statusCode >= 400) record.counts.errors += 1;

    // Identify the CDN from the host currently delivering segments.
    if (isSegment(kind) && (!record.cdn || record.cdn.host !== host)) {
      const identified = identifyCdn(host, headers);
      record.cdn = { host, provider: identified.provider, evidence: identified.evidence };
    }

    this.onChange(details.tabId, { entry });
  }

  handleError(details) {
    const record = this.record(details.tabId, false);
    if (!record) return;
    const pending = record.pending.get(details.requestId);
    record.pending.delete(details.requestId);
    if (!pending) return;
    const kind = classifyMediaRequest(details.url, null, details.type);
    if (!kind) return;
    record.counts.errors += 1;
    record.requests.push({
      url: details.url,
      host: hostOf(details.url),
      kind,
      frameId: details.frameId,
      type: details.type,
      startedAt: pending.startedAt,
      durationMs: Math.max(0, details.timeStamp - pending.startedAt),
      bytes: null,
      status: null,
      error: details.error || 'request failed',
      fromCache: false,
    });
    record.seq += 1;
    this.onChange(details.tabId, { entry: record.requests[record.requests.length - 1] });
  }

  // ---------------------------------------------------------------------------
  // Snapshots
  // ---------------------------------------------------------------------------

  /** Media requests started but not yet finished, and the bytes they promised. */
  inFlight(record) {
    let count = 0;
    let bytes = 0;
    let unknown = 0;
    for (const pending of record.pending.values()) {
      if (!pending.kind) continue; // headers not in yet, or not media
      count += 1;
      if (pending.bytes) bytes += pending.bytes;
      else unknown += 1;
    }
    return { count, bytes, unknownSizes: unknown };
  }

  /** Everything a newly connected frame needs. */
  fullSnapshot(tabId) {
    const record = this.record(tabId, false);
    if (!record) {
      return {
        reset: true, requests: [], counts: { total: 0, segments: 0, manifests: 0, errors: 0 },
        cdn: null, protocolKinds: [], seq: 0, inFlight: { count: 0, bytes: 0, unknownSizes: 0 },
      };
    }
    return {
      reset: true,
      requests: record.requests.slice(),
      counts: { ...record.counts },
      cdn: record.cdn,
      protocolKinds: Array.from(record.kinds),
      seq: record.seq,
      inFlight: this.inFlight(record),
    };
  }

  /** Only what has arrived since `sinceSeq`, to keep the 2 Hz push cheap. */
  deltaSnapshot(tabId, sinceSeq) {
    const record = this.record(tabId, false);
    if (!record) return null;
    const newCount = record.seq - sinceSeq;
    const requests = newCount > 0 ? record.requests.slice(Math.max(0, record.requests.length - newCount)) : [];
    return {
      reset: false,
      requests,
      counts: { ...record.counts },
      cdn: record.cdn,
      protocolKinds: Array.from(record.kinds),
      seq: record.seq,
      inFlight: this.inFlight(record),
    };
  }

  protocolLabel(tabId) {
    const record = this.record(tabId, false);
    if (!record) return null;
    if (record.kinds.has('hls-manifest')) return 'HLS';
    if (record.kinds.has('dash-manifest')) return 'DASH';
    if (record.kinds.has('smooth-manifest')) return 'MSS';
    if (record.kinds.has('segment')) return 'SEG';
    if (record.kinds.has('media-file')) return 'FILE';
    return null;
  }
}

function flattenHeaders(headers) {
  const out = {};
  if (!headers) return out;
  for (const header of headers) {
    const name = header.name.toLowerCase();
    if (!HEADERS_OF_INTEREST.has(name)) continue;
    out[name] = header.value;
  }
  return out;
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
