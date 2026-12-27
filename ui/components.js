/* Shared by the extension pages and the overlay's isolated world. All player
 * and tab strings are text nodes, including the ones in copyable buttons. */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  const paths = {
    tower: 'M10 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16Zm0 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM8 7l5 3-5 3ZM15 17l2-2 5 5-2 2Z',
    refresh: 'M20 10a8 8 0 1 0-1.5 7M20 4v6h-6',
    settings: 'M4 6h7m4 0h5M4 12h2m4 0h10M4 18h10m4 0h2M15 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-5 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
    overlay: 'M10 19H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4M13 13h9v7h-9Z',
    panel: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2Zm10 0v16',
    link: 'M10 13a5 5 0 0 0 7 .2l3-3a5 5 0 0 0-7-7l-1.6 1.6M14 11a5 5 0 0 0-7-.2l-3 3a5 5 0 0 0 7 7l1.6-1.6',
    copy: 'M10 8h9q2 0 2 2v9q0 2-2 2h-9q-2 0-2-2v-9q0-2 2-2ZM15 5V4q0-2-2-2H5Q3 2 3 4v9q0 2 2 2',
    download: 'M12 3v12m-5-5 5 5 5-5M4 15v4q0 2 2 2h12q2 0 2-2v-4',
    sheet: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 9h18M3 15h18M10 9v12',
    code: 'M9 3H7q-2 0-2 2v4q0 3-3 3 3 0 3 3v4q0 2 2 2h2m6-18h2q2 0 2 2v4q0 3 3 3-3 0-3 3v4q0 2-2 2h-2',
    close: 'M6 6l12 12M6 18 18 6',
    minus: 'M5 12h14',
    plus: 'M5 12h14M12 5v14',
    chevron: 'm6 9 6 6 6-6',
    check: 'm4 12 5 5L20 6',
    video: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM10 9l5 3-5 3Z',
    playback: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM10 8.5l5.5 3.5-5.5 3.5Z',
    history: 'M2 12h5l3-9 4 18 3-9h5',
    frames: 'M3 7l9-4 9 4-9 4Zm0 5 9 4 9-4M3 17l9 4 9-4',
    buffer: 'M3 7h18v10H3ZM7 10v4m4-4v4m4-4v4',
    stream: 'M9 8a5 5 0 0 0 0 8m6-8a5 5 0 0 1 0 8M6 5a9 9 0 0 0 0 14M18 5a9 9 0 0 1 0 14M13 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z',
    network: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3q-8 9 0 18 8-9 0-18Z',
    qoe: 'M4 18a9 9 0 1 1 16 0ZM12 14l5-6',
    audio: 'M2 9h4l5-4v14l-5-4H2Zm13-1q4 4 0 8m3-11q7 7 0 14',
    tracks: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM6 15h6m3 0h3M6 11h2m3 0h7',
    drm: 'M5 10h14v11H5Zm3 0V7a4 4 0 0 1 8 0v3m-4 4v3',
    ladder: 'M4 20v-3m5 3v-7m5 7V9m5 11V4',
    changes: 'M3 17 9 11l4 4 8-9m-7 0h7v7',
    events: 'M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1',
    alerts: 'M10 4a2.3 2.3 0 0 1 4 0l8 14q1 3-2 3H4q-3 0-2-3ZM12 9v4m0 4v.1',
  };

  function icon(name, size = 16) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', size);
    svg.setAttribute('height', size);
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'icon ' + name);
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', paths[name]);
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', name === 'tower' ? 1 : 1.75);
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.setAttribute('fill', name === 'tower' ? 'currentColor' : 'none');
    svg.append(path);
    return svg;
  }

  function node(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function setText(el, value) {
    if (el.textContent !== value) el.textContent = value;
  }

  function brand() {
    const title = node('span', 'brand');
    title.append(icon('tower', 22), 'Spyglass');
    return title;
  }

  function reading(view, section, key) {
    return view.sections.find((s) => s.id === section)?.rows?.find((r) => r.key === key);
  }

  // Compose the short readout from the same formatted rows as Copy stats.
  function qualityBanner(root) {
    const meta = node('div', 'hero-meta');
    const value = node('div', 'hero-value');
    const detail = node('div', 'hero-detail');
    root.append(meta, value, detail);
    return (view) => {
      const state = reading(view, 'playback', 'state');
      const live = reading(view, 'playback', 'duration')?.value === 'LIVE';
      const protocol = reading(view, 'stream', 'protocol')?.value;
      const resolution = reading(view, 'video', 'resolution')?.value;
      const info = [resolution, protocol?.split(' (')[0]].filter((v) => v && v !== VPI.fmt.UNAVAILABLE);
      detail.title = protocol || '';
      meta.className = 'hero-meta ' + (state?.tone || 'dim');
      setText(meta, [view.hero.meta?.replace('\n', '  ·  '), live && 'Live'].filter(Boolean).join('  ·  '));
      setText(value, view.hero.value);
      setText(detail, info.join('  ·  '));
    };
  }

  function highlights(root) {
    const cells = [
      ['Frame rate', 'video', 'fps', 'fps'],
      ['Buffer ahead', 'buffer', 'ahead', 'sec'],
      ['Dropped', 'frames', 'dropped', 'frames'],
    ].map(([label, section, key, suffix]) => {
      const cell = node('div', 'metric');
      const value = node('span', 'metric-value');
      const unit = node('span', 'metric-unit');
      cell.append(node('div', 'metric-label', label), value, unit);
      root.append(cell);
      return (view) => {
        const row = reading(view, section, key);
        const missing = !row || row.value === VPI.fmt.UNAVAILABLE;
        value.className = 'metric-value ' + (missing ? 'dim' : row.tone || '');
        setText(value, missing ? VPI.fmt.UNAVAILABLE : row.value.replace(/ sec$/, ''));
        setText(unit, missing ? '' : ' ' + (suffix === 'frames' && row.value === '1' ? 'frame' : suffix));
        cell.title = row?.title || '';
      };
    });
    return (view) => cells.forEach((update) => update(view));
  }

  VPI.ui = { node, icon, brand, setText, qualityBanner, highlights, reading };
})();
