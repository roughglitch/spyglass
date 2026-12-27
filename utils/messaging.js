/**
 * Tab/frame plumbing shared by the popup and the side panel.
 *
 * Both surfaces need the same thing: find the active tab, discover which frames
 * have video, and talk to the frame holding the video under inspection.
 */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  if (VPI.messaging) return;

  /** chrome.tabs.sendMessage as a promise; resolves null instead of throwing. */
  const sendToTab = (tabId, message, frameId) =>
    new Promise((resolve) => {
      const options = frameId == null ? {} : { frameId };
      try {
        chrome.tabs.sendMessage(tabId, message, options, (response) => {
          // lastError must be read, or Chrome logs "unchecked runtime.lastError".
          if (chrome.runtime.lastError) resolve(null);
          else resolve(response);
        });
      } catch {
        resolve(null);
      }
    });

  const sendToWorker = (message) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(response);
        });
      } catch {
        resolve(null);
      }
    });

  const activeTab = () =>
    new Promise((resolve) => {
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve((tabs && tabs[0]) || null));
      } catch {
        resolve(null);
      }
    });

  /** Pages where Chrome does not allow content scripts to run. */
  const isInspectable = (url) => /^(https?|file):/.test(url || '');

  // The side panel is the default surface, so openPanelOnActionClick starts true.
  const DEFAULTS = { updateMs: 500, compact: false, autoEnable: false, openPanelOnActionClick: true, alerts: true, theme: 'system', font: 'default', rotate: 0, textScale: 1 };

  const getSettings = () =>
    new Promise((resolve) => {
      try {
        chrome.storage.local.get(['vpi:settings'], (result) => {
          resolve({ ...DEFAULTS, ...((result && result['vpi:settings']) || {}) });
        });
      } catch {
        resolve({ ...DEFAULTS });
      }
    });

  /**
   * Probe every frame that might hold a video. The service worker's inventory is
   * the fast path; frame 0 is always probed as well, so a freshly loaded page
   * works before its port handshake lands.
   */
  async function getFrames(tabId) {
    const response = await sendToWorker({ type: 'vpi:getFrames', tabId });
    const frameIds = new Set([0]);
    if (response && response.ok) {
      for (const frame of response.frames) frameIds.add(frame.frameId);
    }

    const probes = await Promise.all(
      Array.from(frameIds).map(async (frameId) => {
        const ping = await sendToTab(tabId, { type: 'vpi:ping' }, frameId);
        if (!ping || !ping.ok) return null;
        return {
          frameId,
          url: ping.url,
          isTopFrame: ping.isTopFrame,
          enabled: ping.enabled,
          selectedId: ping.selectedId,
          videos: ping.videos || [],
        };
      }),
    );

    const reachable = probes.filter(Boolean);
    return {
      // Frames worth showing: any with a video, plus the top frame for context.
      frames: reachable.filter((frame) => frame.videos.length || frame.isTopFrame),
      anyReachable: reachable.length > 0,
    };
  }

  /** The frame the UI should read stats from. */
  function resolveTarget(frames) {
    const withVideo = frames.filter((frame) => frame.videos.length);
    return withVideo.find((frame) => frame.enabled) || withVideo[0] || frames[0] || null;
  }

  VPI.messaging = { DEFAULTS, sendToTab, sendToWorker, activeTab, isInspectable, getSettings, getFrames, resolveTarget };
})();
