/**
 * Service worker (MV3).
 *
 * Owns the webRequest observer, keeps a per-tab inventory of frames that have
 * video, pushes network deltas to connected content scripts, and answers the
 * popup. All state is in memory and per-session — nothing is persisted or sent
 * anywhere (PRD §43).
 */

import { RequestMonitor } from '../network/request-monitor.js';

const PUSH_THROTTLE_MS = 400;
const BADGE_THROTTLE_MS = 1500;

/** tabId -> Set<{ port, frameId, sentSeq }> */
const connections = new Map();
/** tabId -> Map<frameId, { url, videos, selectedId, at }> */
const inventory = new Map();

const pushTimers = new Map();
const badgeTimers = new Map();

const monitor = new RequestMonitor((tabId, change) => {
  schedulePush(tabId, !!change.reset);
  scheduleBadge(tabId);
});

monitor.register();

// -----------------------------------------------------------------------------
// Content script connections
// -----------------------------------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'vpi-content') return;
  const sender = port.sender || {};
  const tabId = sender.tab ? sender.tab.id : null;
  if (tabId == null) return;

  const connection = { port, frameId: sender.frameId ?? 0, sentSeq: 0, sentInFlight: '', alertWorst: null, alertCount: 0 };
  if (!connections.has(tabId)) connections.set(tabId, new Set());
  connections.get(tabId).add(connection);

  try {
    port.postMessage({ type: 'hello', frameId: connection.frameId, tabId });
    const snapshot = monitor.fullSnapshot(tabId);
    connection.sentSeq = snapshot.seq;
    port.postMessage({ type: 'network', payload: snapshot });
  } catch {
    /* the frame went away mid-handshake */
  }

  port.onMessage.addListener((message) => {
    if (!message) return;
    if (message.type === 'alerts') {
      // Alerts are per frame; the badge shows the worst across the tab.
      connection.alertWorst = message.worst || null;
      connection.alertCount = message.count || 0;
      scheduleBadge(tabId);
      return;
    }
    if (message.type !== 'videos') return;
    if (!inventory.has(tabId)) inventory.set(tabId, new Map());
    inventory.get(tabId).set(connection.frameId, {
      url: sender.url || null,
      videos: message.videos || 0,
      selectedId: message.selectedId || null,
      at: Date.now(),
    });
    scheduleBadge(tabId);
  });

  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    const set = connections.get(tabId);
    if (set) {
      set.delete(connection);
      if (!set.size) connections.delete(tabId);
    }
    const frames = inventory.get(tabId);
    if (frames) frames.delete(connection.frameId);
  });
});

function schedulePush(tabId, reset) {
  if (!connections.has(tabId)) return;
  if (reset) {
    // A navigation invalidates every frame's view of the tab's requests.
    const frames = inventory.get(tabId);
    if (frames) frames.clear();
    flushPush(tabId, true);
    return;
  }
  if (pushTimers.has(tabId)) return;
  pushTimers.set(
    tabId,
    setTimeout(() => {
      pushTimers.delete(tabId);
      flushPush(tabId, false);
    }, PUSH_THROTTLE_MS),
  );
}

function flushPush(tabId, reset) {
  const set = connections.get(tabId);
  if (!set) return;
  for (const connection of set) {
    try {
      const payload = reset ? monitor.fullSnapshot(tabId) : monitor.deltaSnapshot(tabId, connection.sentSeq);
      if (!payload) continue;
      // Nothing new to say only if neither the request list nor the in-flight
      // figures moved — in-flight changes matter on their own.
      const inFlightKey = payload.inFlight ? `${payload.inFlight.count}:${payload.inFlight.bytes}` : '';
      if (!reset && !payload.requests.length && payload.seq === connection.sentSeq && inFlightKey === connection.sentInFlight) continue;
      connection.sentSeq = payload.seq;
      connection.sentInFlight = inFlightKey;
      connection.port.postMessage({ type: 'network', payload });
    } catch {
      /* disconnected port; onDisconnect will clean it up */
    }
  }
}

// -----------------------------------------------------------------------------
// Toolbar badge — shows the detected delivery type at a glance
// -----------------------------------------------------------------------------

function scheduleBadge(tabId) {
  if (badgeTimers.has(tabId)) return;
  badgeTimers.set(
    tabId,
    setTimeout(() => {
      badgeTimers.delete(tabId);
      updateBadge(tabId);
    }, BADGE_THROTTLE_MS),
  );
}

/** The worst alert severity reported by any frame in the tab, or null. */
function tabAlertState(tabId) {
  const set = connections.get(tabId);
  if (!set) return { worst: null, count: 0 };
  let worst = null;
  let count = 0;
  for (const connection of set) {
    count += connection.alertCount || 0;
    if (connection.alertWorst === 'bad') worst = 'bad';
    else if (connection.alertWorst === 'warn' && worst !== 'bad') worst = 'warn';
  }
  return { worst, count };
}

function updateBadge(tabId) {
  const label = monitor.protocolLabel(tabId);
  const frames = inventory.get(tabId);
  let videoCount = 0;
  if (frames) for (const frame of frames.values()) videoCount += frame.videos;

  // An alert outranks the protocol label: the point of the badge is that you can
  // see trouble without opening anything.
  const alert = tabAlertState(tabId);
  const text = alert.worst ? '!' : label || (videoCount ? String(videoCount) : '');
  const color = alert.worst === 'bad' ? '#b33525' : alert.worst === 'warn' ? '#965013' : label ? '#00694e' : '#1b1c14';
  try {
    chrome.action.setBadgeText({ tabId, text });
    chrome.action.setBadgeBackgroundColor({ tabId, color });
    chrome.action.setTitle({
      tabId,
      title: alert.worst
        ? `Spyglass — ${alert.count} playback alert${alert.count === 1 ? '' : 's'}`
        : text
          ? `Spyglass — ${label ? `${label} detected` : ''}${label && videoCount ? ', ' : ''}${videoCount ? `${videoCount} video element${videoCount === 1 ? '' : 's'}` : ''}`
          : 'Spyglass — Video Playback Inspector',
    });
  } catch {
    /* the tab closed between the schedule and the flush */
  }
}

// -----------------------------------------------------------------------------
// Toolbar action behaviour: popup (default) or side panel
// -----------------------------------------------------------------------------

/**
 * The side panel is the default surface: the manifest declares no
 * `default_popup`, so a click reaches either `setPanelBehavior` (which opens the
 * panel natively) or `action.onClicked` below. That ordering matters — a popup
 * declared in the manifest would take precedence over the panel and would win
 * on the very first click, before this worker had ever run.
 *
 * The popup is therefore attached at runtime, and only when the user opts out of
 * panel mode.
 */
async function applyActionBehavior() {
  // Absent setting means "not chosen yet", which is panel mode.
  let usePanel = true;
  try {
    const stored = await chrome.storage.local.get('vpi:settings');
    const settings = stored['vpi:settings'];
    if (settings && settings.openPanelOnActionClick === false) usePanel = false;
  } catch {
    /* keep the default */
  }
  try {
    if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: usePanel });
    }
    // An empty string detaches the popup, letting onClicked fire instead.
    await chrome.action.setPopup({ popup: usePanel ? '' : 'popup/popup.html' });
  } catch {
    /* if the side panel API is unavailable, fall back to the popup */
    try {
      await chrome.action.setPopup({ popup: 'popup/popup.html' });
    } catch {
      /* nothing further to do */
    }
  }
}

chrome.runtime.onInstalled.addListener(applyActionBehavior);
chrome.runtime.onStartup.addListener(applyActionBehavior);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes['vpi:settings']) return;
  const before = changes['vpi:settings'].oldValue || {};
  const after = changes['vpi:settings'].newValue || {};
  if (before.openPanelOnActionClick !== after.openPanelOnActionClick) applyActionBehavior();
});

// Fires only when no popup is attached, i.e. in panel mode. This covers the
// first click on a fresh profile, before applyActionBehavior has run.
chrome.action.onClicked.addListener(async (tab) => {
  try {
    if (chrome.sidePanel && chrome.sidePanel.open && tab && tab.windowId != null) {
      await chrome.sidePanel.open({ windowId: tab.windowId });
    }
  } catch {
    /* ignore — the user can still open the panel from Chrome's side panel menu */
  }
});

// Applying the behaviour on load as well as on install/startup means a revived
// worker re-asserts it, rather than waiting for the next browser start.
applyActionBehavior();

// -----------------------------------------------------------------------------
// Keyboard shortcut
// -----------------------------------------------------------------------------

/**
 * Toggle the in-page overlay from the keyboard. This is the only way to reach it
 * during fullscreen playback: the toolbar and the side panel are both hidden
 * there, and the overlay is the surface that still renders.
 *
 * The message goes to the one frame that actually has video, taken from the
 * inventory the content scripts report, so a page with an ad iframe does not end
 * up toggling two overlays.
 */
async function toggleOverlayInTab(tabId) {
  const frames = inventory.get(tabId);
  let target = 0;
  let most = -1;
  if (frames) {
    for (const [frameId, info] of frames) {
      if ((info.videos || 0) > most) {
        most = info.videos || 0;
        target = frameId;
      }
    }
  }
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'vpi:toggleOverlay' }, { frameId: target });
  } catch {
    // The frame may not be reachable (no content script on this page).
  }
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-overlay') return;
  try {
    const tabId = tab && tab.id != null ? tab.id : (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
    if (tabId != null) await toggleOverlayInTab(tabId);
  } catch {
    /* nothing to do if the active tab cannot be resolved */
  }
});

// -----------------------------------------------------------------------------
// Tab lifecycle
// -----------------------------------------------------------------------------

chrome.tabs.onRemoved.addListener((tabId) => {
  monitor.dropTab(tabId);
  connections.delete(tabId);
  inventory.delete(tabId);
  clearTimeout(pushTimers.get(tabId));
  pushTimers.delete(tabId);
  clearTimeout(badgeTimers.get(tabId));
  badgeTimers.delete(tabId);
});

// -----------------------------------------------------------------------------
// Popup messaging
// -----------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || typeof message.type !== 'string') return false;

  switch (message.type) {
    case 'vpi:getFrames': {
      const tabId = message.tabId;
      const frames = inventory.get(tabId);
      const list = [];
      if (frames) {
        for (const [frameId, info] of frames) {
          list.push({ frameId, url: info.url, videos: info.videos, selectedId: info.selectedId, at: info.at });
        }
      }
      list.sort((a, b) => a.frameId - b.frameId);
      respond({ ok: true, frames: list, network: summariseNetwork(tabId) });
      return false;
    }
    case 'vpi:getNetwork':
      respond({ ok: true, network: summariseNetwork(message.tabId) });
      return false;
    default:
      return false;
  }
});

function summariseNetwork(tabId) {
  const snapshot = monitor.fullSnapshot(tabId);
  return {
    counts: snapshot.counts,
    cdn: snapshot.cdn,
    protocol: monitor.protocolLabel(tabId),
    protocolKinds: snapshot.protocolKinds,
  };
}
