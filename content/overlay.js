/**
 * Floating overlay (PRD §8, §9, §48).
 *
 * Rendered into a shadow root so neither the page's CSS nor its DOM structure
 * can interfere. Rows are updated in place rather than re-rendered, so the 2 Hz
 * refresh does not thrash layout or break text selection.
 */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  if (VPI.Overlay) return;

  const HOST_ID = 'vpi-overlay-host';
  const MAX_Z = '2147483647';

  class Overlay {
    /** @param {{onCommand?: (name: string) => void}} options */
    constructor(options = {}) {
      this.options = options;
      this.host = null;
      this.root = null;
      this.panel = null;
      this.sections = null;
      this.collapsed = false;
      this.compact = false;
      this.position = null; // { left, top } once dragged
      this.closedSections = new Set(['drm']);
      this.visible = false;
      this._toastTimer = null;
      this._fullscreenHandler = () => this._syncFullscreen();
    }

    // -------------------------------------------------------------------------
    // Mount / unmount
    // -------------------------------------------------------------------------

    mount() {
      if (this.host) {
        this.host.style.display = '';
        this.visible = true;
        this._syncFullscreen();
        return;
      }

      this.host = document.createElement('div');
      this.host.id = HOST_ID;
      // Even a zero-size flex item adds a gap. Keep the host out of layout.
      this.host.style.cssText = `all: initial; position: fixed; inset: 0 auto auto 0; width: 0; height: 0; z-index: ${MAX_Z};`;
      this.root = this.host.attachShadow({ mode: 'open' });

      this._injectStyles();
      this._buildSkeleton();
      // Stay hidden until the themed stylesheet is in, so the base theme never flashes.
      this.panel.style.visibility = 'hidden';
      Promise.resolve(this._styles).finally(() => { if (this.panel) this.panel.style.visibility = ''; });

      (document.body || document.documentElement).appendChild(this.host);
      this.visible = true;

      document.addEventListener('fullscreenchange', this._fullscreenHandler, true);
      document.addEventListener('webkitfullscreenchange', this._fullscreenHandler, true);
      this._syncFullscreen();
    }

    unmount() {
      this.visible = false;
      if (this.host) this.host.style.display = 'none';
    }

    destroy() {
      document.removeEventListener('fullscreenchange', this._fullscreenHandler, true);
      document.removeEventListener('webkitfullscreenchange', this._fullscreenHandler, true);
      if (this.host && this.host.parentNode) this.host.parentNode.removeChild(this.host);
      this.host = null;
      this.root = null;
      this.panel = null;
      this.sections = null;
      clearTimeout(this._toastTimer);
      this.visible = false;
    }

    _injectStyles() {
      // Content-script-injected styles are exempt from the page's CSP, so this
      // works even on pages with a strict style-src.
      const style = document.createElement('style');
      style.textContent = FALLBACK_CSS;
      this.root.appendChild(style);

      try {
        const load = async (file) => {
          const response = await fetch(chrome.runtime.getURL(file));
          if (!response.ok) throw new Error(file);
          return response.text();
        };
        this._styles = Promise.all([load('ui/theme.css'), load('content/overlay.css'), load('ui/themes.css')])
          .then((styles) => { style.textContent = styles.join('\n'); })
          .catch(() => {});
      } catch {
        /* extension context gone — the fallback stylesheet stands in */
      }
    }

    _buildSkeleton() {
      const { node, icon, brand, qualityBanner, Sections } = VPI.ui;
      const panel = node('aside', 'panel');
      panel.setAttribute('aria-label', 'Spyglass video inspector');
      const head = node('div', 'head');
      const badge = node('span', 'badge');
      const actions = node('div', 'actions');
      for (const [act, name, tip] of [
        ['copy', 'copy', 'Copy stats'],
        ['export', 'download', 'Export session JSON'],
        ['timeline', 'sheet', 'Export timeline CSV'],
        ['collapse', 'minus', 'Collapse overlay'],
        ['close', 'close', 'Close overlay'],
      ]) {
        const button = node('button', 'icon-button');
        button.dataset.act = act;
        button.append(icon(name));
        button.title = tip;
        button.setAttribute('aria-label', tip);
        button.addEventListener('click', (event) => {
          event.stopPropagation();
          if (act === 'collapse') this.setCollapsed(!this.collapsed);
          else this.options.onCommand?.(act);
        });
        actions.append(button);
      }
      head.append(brand(), badge, actions);
      const hero = node('div', 'hero');
      const tabs = node('div', 'tabs');
      const alerts = node('div', 'alerts-block');
      const body = node('div', 'content');
      const foot = node('div', 'foot');
      const status = node('span', 'status');
      foot.append(status);
      const toast = node('div', 'toast');
      toast.setAttribute('role', 'status');
      panel.append(head, hero, tabs, alerts, body, foot, toast);
      this.root.append(panel);
      // Opening the side panel narrows the page: pull a dragged overlay back into view.
      window.addEventListener('resize', () => { if (this.position) this.setPosition(this.position); });
      let look;
      const applyLook = (s) => {
        look = s;
        panel.dataset.theme = VPI.look.theme(s);
        panel.style.setProperty('--scale', s?.textScale || 1);
        panel.dataset.font = s?.font || 'default';
      };
      setInterval(() => { if (look?.rotate) panel.dataset.theme = VPI.look.theme(look); }, 1000);
      applyLook(this.options.settings);
      chrome.storage?.local.get('vpi:settings', (r) => applyLook(r['vpi:settings']));
      chrome.storage?.onChanged.addListener((c, area) => {
        if (area === 'local' && c['vpi:settings']) applyLook(c['vpi:settings'].newValue);
      });
  let customFace;
  const loadFont = async (font) => {
    if (!font?.data) return;
    const bytes = Uint8Array.from(atob(font.data.split(',')[1]), (c) => c.charCodeAt(0));
    const face = new FontFace('SpyglassCustom', bytes);
    await face.load();
    if (customFace) document.fonts.delete(customFace);
    document.fonts.add((customFace = face));
  };
  chrome.storage?.local.get('vpi:font', (r) => loadFont(r['vpi:font']).catch(() => {}));
  chrome.storage?.onChanged.addListener((c, area) => {
    if (area === 'local' && c['vpi:font']) loadFont(c['vpi:font'].newValue).catch(() => {});
  });
      this.panel = panel;
      this.head = head;
      this.body = body;
      this.badge = badge;
      this.tabs = tabs;
      this.updateBanner = qualityBanner(hero);
      this.status = status;
      this.toast = toast;
      this.sections = new Sections({
        tabs, root: body, alerts,
        closed: this.closedSections,
        onToggle: () => this.options.onCommand?.('persist'),
        onCopy: (value) => this.options.onCommand?.('copy-value', value),
      });
      this._renderCollapsed();
      this._enableDragging(head, panel);
    }

    // -------------------------------------------------------------------------
    // Dragging (PRD §9)
    // -------------------------------------------------------------------------

    _enableDragging(handle, panel) {
      let startX = 0;
      let startY = 0;
      let originLeft = 0;
      let originTop = 0;
      let dragging = false;

      const onMove = (event) => {
        if (!dragging) return;
        // setPosition clamps, so the raw delta is safe to pass straight through.
        this.setPosition({
          left: originLeft + (event.clientX - startX),
          top: originTop + (event.clientY - startY),
        });
      };

      const onUp = () => {
        if (!dragging) return;
        dragging = false;
        panel.classList.remove('dragging');
        handle.classList.remove('grabbing');
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
        if (this.options.onCommand) this.options.onCommand('persist');
      };

      handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || event.target.closest('button')) return;
        const rect = panel.getBoundingClientRect();
        startX = event.clientX;
        startY = event.clientY;
        originLeft = rect.left;
        originTop = rect.top;
        dragging = true;
        panel.classList.add('dragging');
        handle.classList.add('grabbing');
        window.addEventListener('pointermove', onMove, true);
        window.addEventListener('pointerup', onUp, true);
        window.addEventListener('pointercancel', onUp, true);
        event.preventDefault();
      });
    }

    /**
     * Move the panel, keeping a grabbable strip of it on screen. Clamping lives
     * here so both dragging and restoring a saved position are covered — a
     * position saved on a wide monitor must not land off-screen on a laptop.
     * The upper bounds are floored at 0, so a viewport smaller than the margins
     * (or a zero-size window) cannot produce a negative offset.
     */
    setPosition(position) {
      const left = clamp(position.left, 0, Math.max(0, window.innerWidth - (this.panel?.offsetWidth || 334) - 8));
      const top = clamp(position.top, 0, Math.max(0, window.innerHeight - 24));
      this.position = { left, top };
      if (!this.panel) return;
      this.panel.style.left = `${left}px`;
      this.panel.style.top = `${top}px`;
      this.panel.style.right = 'auto';
    }

    _renderCollapsed() {
      if (!this.panel) return;
      this.panel.classList.toggle('collapsed', this.collapsed);
      const button = this.head.querySelector('[data-act="collapse"]');
      button.title = this.collapsed ? 'Expand overlay' : 'Collapse overlay';
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-expanded', String(!this.collapsed));
      button.replaceChildren(VPI.ui.icon(this.collapsed ? 'plus' : 'minus'));
    }

    setCollapsed(collapsed) {
      this.collapsed = collapsed;
      this._renderCollapsed();
      this.options.onCommand?.('persist');
    }

    setCompact(compact) {
      this.compact = compact;
      if (this.panel) this.panel.classList.toggle('compact', compact);
    }

    restore(prefs) {
      if (!prefs) return;
      if (prefs.position) this.setPosition(prefs.position);
      if (typeof prefs.collapsed === 'boolean') {
        this.collapsed = prefs.collapsed;
        this._renderCollapsed();
      }
      if (typeof prefs.compact === 'boolean') this.setCompact(prefs.compact);
      if (Array.isArray(prefs.closedSections)) {
        this.closedSections.clear();
        for (const id of prefs.closedSections) this.closedSections.add(id);
      }
    }

    resetPrefs() {
      this.position = null;
      this.collapsed = false;
      this.closedSections.clear();
      this.closedSections.add('drm');
      if (this.panel) Object.assign(this.panel.style, { left: '', top: '', right: '' });
      this._renderCollapsed();
    }

    prefs() {
      return {
        position: this.position,
        collapsed: this.collapsed,
        compact: this.compact,
        closedSections: Array.from(this.closedSections),
      };
    }

    // -------------------------------------------------------------------------
    // Fullscreen (PRD §40)
    // -------------------------------------------------------------------------

    /**
     * Only the fullscreen element's subtree is rendered, so when a page goes
     * fullscreen the overlay has to be re-parented into it. If the page
     * fullscreened the <video> itself, that is impossible — a video element's
     * children are never rendered — and the overlay is reported as hidden.
     */
    _syncFullscreen() {
      if (!this.host) return;
      const fs = document.fullscreenElement || document.webkitFullscreenElement;
      if (!fs) {
        if (this.host.parentNode !== document.body && document.body) document.body.appendChild(this.host);
        this._setStatusNote(null);
        return;
      }
      const tag = fs.tagName ? fs.tagName.toLowerCase() : '';
      if (tag === 'video' || tag === 'img' || tag === 'canvas') {
        this._setStatusNote('overlay hidden in fullscreen (video element is the fullscreen target)');
        return;
      }
      if (!fs.contains(this.host)) {
        try {
          fs.appendChild(this.host);
          this._setStatusNote(null);
        } catch {
          this._setStatusNote('could not follow into fullscreen');
        }
      }
    }

    _setStatusNote(note) {
      this._statusNote = note;
    }

    // -------------------------------------------------------------------------
    // Rendering
    // -------------------------------------------------------------------------

    /** @param {object} view Output of VPI.buildView(). */
    render(view) {
      if (!this.panel) return;

      const empty = view.badge === '—';
      this.panel.dataset.alert = view.alerts?.worst || '';
      this.panel.classList.toggle('empty', empty);
      this.badge.textContent = empty ? 'Waiting' : view.badge;
      this.status.textContent = this._statusNote || view.status || '';
      this.updateBanner(view);
      this.tabs.hidden = this.body.hidden = empty;
      for (const button of this.head.querySelectorAll('[data-act="copy"], [data-act="export"], [data-act="timeline"]')) {
        button.disabled = empty;
      }
      if (empty) this.sections.clear();
      else this.sections.render(view);
    }

    flash(message) {
      if (!this.toast) return;
      this.toast.textContent = message;
      this.toast.classList.add('show');
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => this.toast.classList.remove('show'), 1400);
    }
  }

  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

  // Remain usable if the extension is reloaded while the styles are in flight.
  const FALLBACK_CSS = `
    :host { all: initial; }
    .panel { position:fixed; top:16px; right:16px; z-index:${MAX_Z}; width:min(334px,95vw);
      max-height:90vh; display:flex; flex-direction:column; font:12px/1.5 system-ui;
      color:#1b1c14; background:#fffdf5; border:1px solid #d9d5c8; border-radius:14px; overflow:hidden }
    .head,.actions,.brand,.section-head,.tabs,.metrics,.row,.chart,.list-item { display:flex; align-items:center; gap:6px }
    .head { cursor:grab }
    .head,.hero,.content,.foot,.alerts-block,.tabs { padding:6px 10px }
    .actions,.row-value,.chart-value,.item-right,.section-count { margin-left:auto }
    button { color:inherit; background:transparent; border:0; font:inherit; cursor:pointer; padding:4px }
    .tab,.metric,.chart-spark { flex:1; min-width:0 }
    .tab[aria-selected=true] { background:#00694e; color:white; border-radius:20px }
    .section-head,.row { width:100%; box-sizing:border-box }
    .content,.alerts-block { overflow:auto; overflow-wrap:anywhere }
    .brand,.hero-value { font:20px Georgia,serif }
    .toast:not(.show),[hidden],.collapsed > :not(.head),.panel:not(.collapsed) .badge { display:none }
    .panel[data-alert=bad],.panel[data-alert=warn] { border-color:#b53620 }
  `;

  VPI.Overlay = Overlay;
})();
