/* Shared chrome for the docked inspector and the toolbar popup. Only these
 * extension pages access tabs, storage, the clipboard and downloads. */
(() => {
  const { ui, fmt, messaging } = globalThis.VPI;
  const { icon, brand, node, setText } = ui;
  const { activeTab, sendToTab } = messaging;
  const byId = (id) => document.getElementById(id);
  const head = document.querySelector('.head');
  const foot = document.querySelector('.foot');
  const placeholder = byId('placeholder');
  const source = byId('source');

  // Static markup only. Never interpolate values from inspected pages here.
  head.append(brand());
  head.insertAdjacentHTML('beforeend', `
    <button class="icon-button" id="refresh" title="Refresh detection" aria-label="Refresh detection"></button>
    <div class="disclosure">
      <button class="icon-button" id="settingsToggle" title="Settings" aria-label="Settings" aria-controls="settings" aria-expanded="false"></button>
      <section class="menu settings" id="settings" aria-label="Settings" hidden>
        <h2>Settings</h2>
        <label>Theme<select id="theme"><option value="system">Follow system</option><optgroup label="Light"><option value="brass">Brass</option><option value="chart">Chart</option><option value="sea-glass">Sea Glass</option><option value="coral">Coral</option><option value="lilac">Lilac</option><option value="rose">Rose</option><option value="sand">Sand</option><option value="sky">Sky</option><option value="moss">Moss</option><option value="paper">Paper</option><option value="slate">Slate</option><option value="citrus">Citrus</option></optgroup><optgroup label="Dark"><option value="midnight">Midnight</option><option value="abyss">Abyss</option><option value="lantern">Lantern</option><option value="forest">Forest</option><option value="plum">Plum</option><option value="ember">Ember</option><option value="graphite">Graphite</option><option value="oled">Oled</option><option value="nebula">Nebula</option><option value="wine">Wine</option><option value="terminal">Terminal</option><option value="nord">Nord</option></optgroup></select></label>
        <label>Font<select id="font"><option value="default">Default</option><option value="custom" hidden>Custom</option><option value="system">System</option><option value="serif">Serif</option><option value="rounded">Rounded</option><option value="mono">Mono</option></select></label>
        <label>Your font<input type="file" id="fontFile" accept=".ttf,.otf,.woff,.woff2"><span class="file-btn">Upload font</span></label>
        <label>Text size<select id="textScale"><option value="0.9">Small</option><option value="1">Default</option><option value="1.15">Large</option><option value="1.3">Extra large</option></select></label>
        <div class="rotate-row">Change theme every<div class="chips"><label><input type="radio" name="rotate" value="0"><span>Off</span></label><label><input type="radio" name="rotate" value="10"><span>10s</span></label><label><input type="radio" name="rotate" value="30"><span>30s</span></label><label><input type="radio" name="rotate" value="60"><span>1m</span></label><label><input type="radio" name="rotate" value="300"><span>5m</span></label><label><input type="radio" name="rotate" value="900"><span>15m</span></label></div><div class="custom-time">Custom <input type="number" id="rotateValue" min="0" aria-label="Custom theme time"><select id="rotateUnit" aria-label="Time unit"><option value="1">seconds</option><option value="60" selected>minutes</option><option value="3600">hours</option></select></div></div>
        <label>Refresh rate
          <select id="updateMs">
            <option value="1000">1 Hz</option>
            <option value="500">2 Hz</option>
            <option value="250">4 Hz</option>
          </select>
        </label>
        <label>Compact overlay<input type="checkbox" role="switch" id="compact"></label>
        <label>Show overlay automatically<input type="checkbox" role="switch" id="autoEnable"></label>
        <label>Playback alerts<input type="checkbox" role="switch" id="alerts"></label>
        <label>Toolbar icon opens side panel<input type="checkbox" role="switch" id="openPanelOnActionClick"></label>
        <button type="button" id="resetDefaults" class="file-btn">Reset to defaults</button>
      </section>
    </div>
    <button id="toggleOverlay" class="primary" disabled><span>Show overlay</span></button>
  `);
  source.insertAdjacentHTML('beforeend', `
    <button class="source-toggle" id="sourceToggle" aria-expanded="false" aria-controls="videosBlock" disabled>
      <span class="source-info">
        <span id="targetTitle" dir="auto"></span>
        <span id="targetUrl"></span>
      </span>
      <span id="videoCount"></span>
    </button>
    <div class="videos" id="videosBlock" hidden><div id="videos"></div></div>
  `);
  placeholder.insertAdjacentHTML('beforeend', `
    <h2 id="emptyTitle"></h2>
    <p id="emptyMessage"></p>
    <div class="shortcut" hidden></div>
  `);
  foot.insertAdjacentHTML('beforeend', `
    <button id="toolsToggle" aria-controls="tools">Actions</button>
    <div class="tools" id="tools" hidden>
      <button id="copyStreamUrl" title="Copy stream URL">Copy URL</button>
      <button id="copyStats">Copy stats</button>
      <button id="copyInfo" title="Copy title, description and yt-dlp command">yt-dlp info</button>
      <button id="copyCmd" title="Copy only the yt-dlp command">yt-dlp command</button>
      <div class="disclosure"><button id="screenshot" aria-expanded="false" aria-controls="shotMenu">Screenshot</button><div id="shotMenu" class="menu" hidden><button id="shotCopy">Copy to clipboard</button><button id="shotDownload">Download PNG</button></div></div>
      <div class="disclosure">
        <button id="exportToggle" aria-expanded="false" aria-controls="exportMenu">Export</button>
        <div id="exportMenu" class="menu" hidden>
          <button id="exportJson">Session JSON</button>
          <button id="exportTimeline">Timeline CSV</button>
        </div>
      </div>
    </div>
    <div class="status" id="status"></div>
    <div class="status" id="openHint" hidden></div>
    <div class="toast" id="toast" role="status"></div>
  `);
  const refresh = byId('refresh');
  const toggle = byId('toggleOverlay');
  const videos = byId('videos');
  const sourceToggle = byId('sourceToggle');
  const status = byId('status');
  const toast = byId('toast');
  const shortcut = placeholder.querySelector('.shortcut');
  const updateBanner = ui.qualityBanner(byId('hero'));
  refresh.append(icon('refresh', 17));
  byId('settingsToggle').append(icon('settings', 18));
  toggle.prepend(icon('overlay'));
  sourceToggle.prepend(icon('video', 20));
  sourceToggle.append(icon('chevron'));
  byId('copyStreamUrl').prepend(icon('link'));
  byId('copyStats').prepend(icon('copy'));
  byId('copyInfo').prepend(icon('code'));
  byId('screenshot').prepend(icon('video'));
  byId('screenshot').append(icon('chevron', 13));
  byId('copyCmd').prepend(icon('copy'));
  byId('exportToggle').prepend(icon('download'));
  byId('exportToggle').append(icon('chevron', 13));
  byId('exportJson').prepend(icon('code'));
  byId('exportTimeline').prepend(icon('sheet'));

  const state = {
    tab: null, frames: [], frameId: null, enabled: false,
    settings: { ...messaging.DEFAULTS }, response: null,
  };
  let surface;
  let timer;
  let toastTimer;
  let pollCount = 0;
  // An explicit retarget supersedes in-flight replies from the previous tab.
  // Periodic polls can skip a beat when a player takes longer to respond.
  let generation = 0;
  let pending = false;
  let videoSignature;

  function notify(message, tone = 'ok') {
    toast.className = 'toast show ' + tone;
    toast.textContent = message;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2400);
  }

  function disclosure(button, panel) {
    function open(visible) {
      button.setAttribute('aria-expanded', String(visible));
      panel.hidden = !visible;
    }
    button.addEventListener('click', () => open(panel.hidden));
    document.addEventListener('click', (event) => {
      if (button.contains(event.target)) return;
      if (!panel.contains(event.target) || event.target.closest('button')) open(false);
    });
    document.addEventListener('focusin', (event) => {
      if (!button.contains(event.target) && !panel.contains(event.target)) open(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || panel.hidden) return;
      event.preventDefault();
      open(false);
      button.focus();
    });
    return open;
  }

  disclosure(byId('settingsToggle'), byId('settings'));
  const showExport = disclosure(byId('exportToggle'), byId('exportMenu'));
  const showVideos = disclosure(sourceToggle, byId('videosBlock'));

  function renderSource() {
    const total = state.frames.reduce((sum, frame) => sum + frame.videos.length, 0);
    sourceToggle.disabled = !total;
    setText(byId('videoCount'), total ? total + (total === 1 ? ' video' : ' videos') : '');
    if (!total) showVideos(false);
    // Keep the current choice focused across the periodic frame probes.
    const signature = JSON.stringify([state.frameId, state.frames]);
    if (signature === videoSignature) return;
    videoSignature = signature;
    const focus = document.activeElement?.dataset.video;
    const multiFrame = state.frames.filter((f) => f.videos.length).length > 1;
    videos.replaceChildren();
    for (const frame of state.frames) {
      if (!frame.videos.length) continue;
      if (multiFrame) {
        videos.append(node('div', 'frame-label', frame.isTopFrame ? 'Main frame' : 'Frame ' + frame.frameId + ' · ' + (fmt.hostOf(frame.url) || '')));
      }
      for (const info of frame.videos) {
        const selected = state.frameId === frame.frameId && frame.selectedId === info.id;
        const button = node('button', 'video-option');
        button.setAttribute('aria-pressed', String(selected));
        button.dataset.video = frame.frameId + '-' + info.id;
        const name = node('span', 'video-name', info.tag);
        const details = [
          info.width && info.height ? info.width + '×' + info.height : 'No metadata',
          'rendered ' + info.renderedWidth + '×' + info.renderedHeight,
          info.live && 'live', !info.visible && 'hidden', info.muted && 'muted',
        ];
        const line = node('span', 'video-detail', details.filter(Boolean).join(' · '));
        button.append(name, node('span', 'video-state', info.paused ? 'Paused' : 'Playing'), line);
        if (selected) button.prepend(icon('check'));
        button.addEventListener('click', () => select(frame.frameId, info.id));
        videos.append(button);
        if (focus === button.dataset.video) button.focus({ preventScroll: true });
      }
    }
  }

  function renderToggle() {
    toggle.disabled = state.frameId == null;
    toggle.classList.toggle('on', state.enabled);
    setText(toggle.querySelector('span'), state.enabled ? 'Hide overlay' : 'Show overlay');
    shortcut.hidden = toggle.disabled || !shortcut.childElementCount;
  }

  function showShortcut(commands) {
    const openKeys = commands.find((command) => command.name === '_execute_action')?.shortcut;
    if (openKeys) {
      setText(byId('openHint'), openKeys + ' opens Spyglass');
      byId('openHint').hidden = false;
    }
    const keys = commands.find((command) => command.name === 'toggle-overlay')?.shortcut;
    if (!keys) return;
    for (const key of keys.split('+')) shortcut.append(node('kbd', '', key));
    shortcut.append('Toggle overlay');
    shortcut.hidden = toggle.disabled;
    toggle.title = 'Toggle overlay (' + keys + ')';
  }

  function empty(title, message) {
    if (state.response) surface.clear();
    state.response = null;
    document.body.classList.add('empty');
    placeholder.hidden = false;
    byId('tools').hidden = true;
    showExport(false);
    setText(byId('emptyTitle'), title);
    setText(byId('emptyMessage'), message);
    setText(status, 'Playback data stays in your browser');
    updateBanner({ hero: { value: 'Video inspector' }, sections: [] });
  }

  function reset() {
    state.frames = [];
    state.frameId = null;
    state.enabled = false;
    videoSignature = null;
    renderToggle();
    renderSource();
    empty('Looking for video', 'Checking the current tab for a player…');
  }

  async function detect(token) {
    const tab = await activeTab();
    if (token !== generation) return;
    if (tab?.id !== state.tab?.id) reset();
    state.tab = tab;
    setText(byId('targetTitle'), tab?.title || fmt.hostOf(tab?.url) || 'Current tab');
    setText(byId('targetUrl'), fmt.hostOf(tab?.url) || tab?.url || '');
    sourceToggle.title = [tab?.title, tab?.url].filter(Boolean).join('\n');
    if (!tab || !messaging.isInspectable(tab.url)) {
      if (state.frameId != null) reset();
      if (tab) empty('This page is restricted', 'Open a website with a video. Chrome blocks inspection on this page.');
      else empty('No active tab', 'Open a website with a video to start inspecting playback.');
      return;
    }

    const { frames, anyReachable } = await messaging.getFrames(tab.id);
    if (token !== generation) return;
    state.frames = frames;
    const current = frames.find((frame) => frame.frameId === state.frameId && frame.videos.length);
    const target = current || messaging.resolveTarget(frames);
    state.frameId = target?.frameId ?? null;
    state.enabled = !!target?.enabled;
    renderToggle();
    renderSource();
    if (!anyReachable) empty('Reload this tab', 'Reload the page so Spyglass can connect to its video player.');
  }

  async function poll(token, probe) {
    if (probe || state.frameId == null || ++pollCount % 6 === 0) await detect(token);
    if (token !== generation || state.frameId == null) return;
    const response = await sendToTab(state.tab.id, { type: 'vpi:getStats' }, state.frameId);
    if (token !== generation) return;
    if (!response?.ok || !response.view) {
      empty('Waiting for a video', 'Play a video in this tab. Its resolution, frame rate and buffer will appear here automatically.');
      return;
    }
    state.response = response;
    document.body.classList.remove('empty');
    placeholder.hidden = true;
    byId('tools').hidden = false;
    updateBanner(response.view);
    setText(status, response.view.status);
    surface.render(response);
  }

  async function tick(probe = false) {
    if (document.hidden || (pending && !probe)) return;
    const token = ++generation;
    pending = true;
    try {
      await poll(token, probe);
    } finally {
      if (token === generation) pending = false;
    }
  }

  function restartTimer() {
    clearInterval(timer);
    timer = setInterval(tick, state.settings.updateMs);
  }

  async function setOverlay(enabled) {
    if (state.frameId == null) return;
    const { tab, frameId, frames } = state;
    for (const frame of frames) {
      if (frame.frameId !== frameId && frame.enabled) {
        await sendToTab(tab.id, { type: 'vpi:setEnabled', enabled: false }, frame.frameId);
        frame.enabled = false;
      }
    }
    const response = await sendToTab(tab.id, { type: 'vpi:setEnabled', enabled }, frameId);
    if (tab.id !== state.tab?.id || frameId !== state.frameId) return;
    if (!response?.ok) return notify('Could not reach the player', 'warn');
    state.enabled = !!response.enabled;
    const frame = frames.find((f) => f.frameId === frameId);
    if (frame) frame.enabled = state.enabled;
    renderToggle();
  }

  async function select(frameId, id) {
    showVideos(false);
    sourceToggle.focus();
    const tabId = state.tab.id;
    const moveOverlay = state.enabled || surface.popup;
    const result = await sendToTab(tabId, { type: 'vpi:select', id }, frameId);
    if (!result?.ok || state.tab?.id !== tabId) return;
    state.frameId = frameId;
    if (moveOverlay) await setOverlay(true);
    await tick(true);
  }

  toggle.addEventListener('click', () => setOverlay(!state.enabled));
  refresh.addEventListener('click', async () => {
    for (const frame of state.frames) {
      await sendToTab(state.tab.id, { type: 'vpi:refresh' }, frame.frameId);
    }
    await tick(true);
    notify('Detection refreshed');
  });

  async function copy(value, confirmation) {
    try {
      await navigator.clipboard.writeText(value);
      notify(confirmation);
    } catch {
      notify('Clipboard access blocked', 'warn');
    }
  }

  byId('copyStreamUrl').addEventListener('click', () => {
    const urls = state.response?.snapshot.streamUrls;
    if (!urls?.primary) return notify('No stream URL detected yet', 'warn');
    copy(urls.primary, urls.drmProtected ? 'URL copied · DRM licence required' : 'Stream URL copied');
  });

  disclosure(byId('screenshot'), byId('shotMenu'));
  const grabFrame = async () => {
    if (state.frameId == null) throw new Error('No video detected yet');
    const shot = await sendToTab(state.tab.id, { type: 'vpi:screenshot' }, state.frameId);
    if (!shot?.ok) throw new Error(shot?.reason || 'Could not reach the player');
    return shot.url;
  };
  byId('shotDownload').addEventListener('click', async () => {
    try {
      const link = document.createElement('a');
      link.href = await grabFrame();
      link.download = 'spyglass-frame-' + stamp(new Date()) + '.png';
      link.click();
      notify('Screenshot saved');
    } catch (error) { notify(error.message, 'warn'); }
  });
  byId('shotCopy').addEventListener('click', async () => {
    try {
      // The promise goes into ClipboardItem so the click still counts as a user gesture.
      const png = grabFrame().then((url) => fetch(url)).then((r) => r.blob());
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      notify('Screenshot copied');
    } catch { notify('Could not copy this frame', 'warn'); }
  });

  const copyYtdlp = async (commandOnly) => {
    const snap = state.response?.snapshot;
    if (!snap) return notify('No video detected yet', 'warn');
    const meta = (await sendToTab(state.tab.id, { type: 'vpi:getMeta' }, 0)) || {};
    const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    // Pages control these strings: encode anything a shell could interpret.
    const safe = (u) => String(u).replace(/["'`$\\\s<>|^!]/g, (c) => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'));
    const page = state.tab.url;
    const stream = snap.streamUrls?.primary;
    // Strip anything a shell or yt-dlp's output template would interpret.
    const name = oneLine(meta.title || state.tab.title).replace(/[\\/:*?"<>|`$%!\u201c\u201d\u201e]/g, '').slice(0, 120).trim();
    const out = '-o "' + (name || '%(title)s') + '.%(ext)s" ';
    let youtube = null;
    try {
      const u = new URL(page);
      const id = u.hostname === 'youtu.be' ? u.pathname.slice(1)
        : /(^|\.)youtube\.com$/.test(u.hostname) ? u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|live)\/([\w-]+)/)?.[1] : null;
      if (id) youtube = 'https://www.youtube.com/watch?v=' + encodeURIComponent(id);
    } catch { /* not a URL */ }
    if (youtube) {
      // Always the YouTube link, never the googlevideo server URL.
      const command = 'yt-dlp ' + out + '--referer "' + safe(page) + '" "' + youtube + '"';
      if (commandOnly) return copy(command, 'Command copied');
      return copy(['# Title: ' + oneLine(meta.title || state.tab.title),
        '# Description: ' + (oneLine(meta.description) || 'not found on the page'),
        '# Page: ' + safe(page), command].join('\n'), 'yt-dlp info copied');
    }
    const lines = [
      '# Title: ' + oneLine(meta.title || state.tab.title),
      '# Description: ' + (oneLine(meta.description) || 'not provided by the page'),
      '# Page: ' + safe(page),
    ];
    if (snap.streamUrls?.drmProtected) lines.push('# DRM protected: no yt-dlp command');
    else {
      lines.push('yt-dlp ' + out + '"' + safe(page) + '"');
      if (stream) lines.push('# If the page is not supported, use the stream:', '# yt-dlp ' + out + '--referer "' + safe(page) + '" "' + safe(stream) + '"');
    }
    if (!commandOnly) return copy(lines.join('\n'), 'yt-dlp info copied');
    if (snap.streamUrls?.drmProtected) return notify('DRM protected: no yt-dlp command', 'warn');
    // Sites yt-dlp knows work best from the page; elsewhere use the stream.
    const known = /(^|\.)(youtube\.com|youtu\.be|facebook\.com|vimeo\.com|instagram\.com|tiktok\.com|twitter\.com|x\.com|dailymotion\.com|twitch\.tv|reddit\.com)$/.test(new URL(page).hostname);
    const useStream = !known && stream && snap.streamUrls.primaryLabel !== 'Newest segment';
    copy('yt-dlp ' + out + (useStream ? '--referer "' + safe(page) + '" "' + safe(stream) : '"' + safe(page)) + '"', 'Command copied');
  };
  byId('copyInfo').addEventListener('click', () => copyYtdlp(false));
  byId('copyCmd').addEventListener('click', () => copyYtdlp(true));

  byId('copyStats').addEventListener('click', () => {
    if (state.response?.text) copy(state.response.text, 'Stats copied');
  });

  function download(data, type, name) {
    const url = URL.createObjectURL(new Blob([data], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  const stamp = (date) => date.toISOString().replace(/[:.]/g, '-');
  byId('exportJson').addEventListener('click', () => {
    const snapshot = state.response?.snapshot;
    if (!snapshot) return;
    download(JSON.stringify(snapshot, null, 2), 'application/json', 'spyglass-' + stamp(new Date(snapshot.capturedAt)) + '.json');
    notify('Session exported');
  });

  byId('exportTimeline').addEventListener('click', async () => {
    if (state.frameId == null) return;
    const result = await sendToTab(state.tab.id, { type: 'vpi:getTimeline' }, state.frameId);
    if (!result?.ok) return notify('No timeline recorded yet', 'warn');
    download(result.csv, 'text/csv', 'spyglass-timeline-' + stamp(new Date()) + '.csv');
    notify('Timeline exported · ' + result.samples + ' samples');
  });

  function renderSettings(settings) {
    state.settings = { ...messaging.DEFAULTS, ...settings };
    byId('updateMs').value = String(state.settings.updateMs);
    byId('theme').value = state.settings.theme;
    byId('font').value = state.settings.font;
    byId('textScale').value = String(state.settings.textScale);
    const rotate = state.settings.rotate || 0;
    const unit = [3600, 60, 1].find((u) => rotate % u === 0);
    byId('rotateValue').value = rotate ? rotate / unit : '';
    if (rotate) byId('rotateUnit').value = String(unit);
    globalThis.VPI.look.apply(state.settings);
    localStorage.setItem('vpi:look', JSON.stringify(state.settings));
    for (const input of byId('settings').querySelectorAll('input')) input.checked = !!state.settings[input.id];
    for (const radio of byId('settings').querySelectorAll('[name=rotate]')) radio.checked = Number(radio.value) === (state.settings.rotate || 0);
    restartTimer();
  }

  byId('resetDefaults').addEventListener('click', async (event) => {
    event.stopPropagation(); // keep the menu open for the second click
    const button = event.currentTarget;
    if (!button.dataset.armed) {
      button.dataset.armed = '1';
      button.textContent = 'Click again to reset';
      setTimeout(() => {
        delete button.dataset.armed;
        button.textContent = 'Reset to defaults';
      }, 4000);
      return;
    }
    const settings = { ...messaging.DEFAULTS };
    await chrome.storage.local.remove(['vpi:font', 'vpi:prefs']);
    await chrome.storage.local.set({ 'vpi:settings': settings });
    for (const frame of state.frames) {
      await sendToTab(state.tab.id, { type: 'vpi:setSettings', settings, reset: true }, frame.frameId);
    }
    localStorage.removeItem('vpi:look');
    localStorage.removeItem('vpi:fontData');
    localStorage.removeItem('toolsCollapsed');
    location.reload();
  });

  byId('settings').addEventListener('change', (event) => {
    const input = event.target;
    if (input.name === 'rotate') {
      renderSettings({ ...state.settings, rotate: Number(input.value), theme: document.documentElement.dataset.theme, rotateFrom: Date.now() });
      chrome.storage.local.set({ 'vpi:settings': state.settings });
      return;
    }
    if (input.id === 'rotateValue' || input.id === 'rotateUnit') {
      if (!byId('rotateValue').value) return;
      const seconds = Math.round(byId('rotateValue').value * byId('rotateUnit').value);
      renderSettings({ ...state.settings, rotate: seconds > 0 ? Math.max(5, seconds) : 0, theme: document.documentElement.dataset.theme, rotateFrom: Date.now() });
      chrome.storage.local.set({ 'vpi:settings': state.settings });
      return;
    }
    if (input.type === 'file') {
      const file = input.files[0];
      input.value = '';
      if (!file) return;
      if (file.size > 3 * 1024 * 1024) return notify('Font must be under 3 MB', 'warn');
      const reader = new FileReader();
      reader.onload = async () => {
        const font = { name: file.name, data: reader.result };
        try {
          await loadFont(font);
          await chrome.storage.local.set({ 'vpi:font': font });
        } catch {
          return notify('Could not load that font', 'warn');
        }
        byId('font').value = 'custom';
        byId('font').dispatchEvent(new Event('change', { bubbles: true }));
        notify('Font added: ' + file.name);
      };
      reader.readAsDataURL(file);
      return;
    }
    const value = input.tagName !== 'SELECT' ? input.checked : ['updateMs', 'textScale'].includes(input.id) ? Number(input.value) : input.value;
    renderSettings({ ...state.settings, [input.id]: value, ...(input.id === 'theme' && { rotateFrom: Date.now() }) });
    chrome.storage.local.set({ 'vpi:settings': state.settings });
    for (const frame of state.frames) {
      sendToTab(state.tab.id, { type: 'vpi:setSettings', settings: state.settings }, frame.frameId);
    }
    if (input.id === 'openPanelOnActionClick') notify(value ? 'Toolbar opens the side panel' : 'Toolbar opens the popup');
  });

  let customFace = globalThis.VPI.look.face;
  const loadFont = async (font) => {
    if (!font?.data) return;
    const bytes = Uint8Array.from(atob(font.data.split(',')[1]), (c) => c.charCodeAt(0));
    const face = new FontFace('SpyglassCustom', bytes);
    await face.load();
    if (customFace) document.fonts.delete(customFace);
    document.fonts.add((customFace = face));
    const option = byId('font').querySelector('[value=custom]');
    option.textContent = font.name.replace(/\.(ttf|otf|woff2?)$/i, '');
    option.hidden = false;
    try {
      localStorage.setItem('vpi:fontData', font.data);
    } catch {
      localStorage.removeItem('vpi:fontData'); // too big to cache
    }
  };
  chrome.storage?.local.get('vpi:font', (r) => loadFont(r['vpi:font']).catch(() => {}));
  chrome.storage?.onChanged.addListener((c, area) => {
    if (area === 'local' && c['vpi:font']) loadFont(c['vpi:font'].newValue).catch(() => {});
  });
  const toolsToggle = byId('toolsToggle');
  const collapseTools = (collapsed) => {
    byId('tools').classList.toggle('collapsed', collapsed);
    toolsToggle.setAttribute('aria-expanded', String(!collapsed));
  };
  toolsToggle.append(icon('chevron', 13));
  collapseTools(localStorage.getItem('toolsCollapsed') === '1');
  toolsToggle.addEventListener('click', () => {
    const collapsed = !byId('tools').classList.contains('collapsed');
    collapseTools(collapsed);
    localStorage.setItem('toolsCollapsed', collapsed ? '1' : '0');
  });
  setInterval(() => {
    if (state.settings.rotate) document.documentElement.dataset.theme = globalThis.VPI.look.theme(state.settings);
  }, 1000);

  ui.start = async (options) => {
    surface = options;
    reset();
    chrome.commands?.getAll(showShortcut);
    renderSettings(await messaging.getSettings());
    chrome.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes['vpi:settings']) renderSettings(changes['vpi:settings'].newValue);
    });
    if (!surface.popup) {
      chrome.tabs?.onActivated.addListener(() => {
        reset();
        tick(true);
      });
      chrome.tabs?.onUpdated.addListener((tabId, info) => {
        if (tabId !== state.tab?.id || !info.status) return;
        if (info.status === 'loading') {
          generation++;
          pending = false;
          reset();
        }
        if (info.status === 'complete') tick(true);
      });
    }
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tick(true);
    });
    await tick(true);
  };
  ui.copyValue = (text) => copy(text, 'Copied to clipboard');
  ui.openPanel = async () => {
    if (!chrome.sidePanel?.open) return notify('Use Chrome’s side panel menu to open Spyglass', 'warn');
    try {
      await chrome.sidePanel.open({ windowId: state.tab.windowId });
      window.close();
    } catch {
      notify('Could not open the side panel', 'warn');
    }
  };
})();
