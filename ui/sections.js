/* The panel and shadow-DOM overlay share navigation and live metric rows. */
(() => {
  const { ui, sparkline, fmt } = globalThis.VPI;
  const { node, icon, setText } = ui;
  const groups = [
    ['Overview', ['history', 'playback', 'buffer', 'qoe']],
    ['Media', ['video', 'frames', 'ladder', 'audio', 'tracks', 'drm']],
    ['Network', ['network', 'urls', 'stream', 'manifest', 'player']],
    ['Logs', ['events', 'changes', 'requests']],
  ];
  const titles = {
    qoe: 'Playback quality', urls: 'Stream URLs', player: 'Player (CMCD)', drm: 'DRM',
    ladder: 'Available qualities', changes: 'Quality changes', requests: 'Media requests',
    events: 'Event log', manifest: 'Manifest health',
  };
  const icons = { urls: 'link', player: 'code', manifest: 'sheet', requests: 'download' };

  function navigation(tabs, root) {
    const panels = new Map();
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', 'Playback diagnostics');

    function activate(index) {
      for (const [i, tab] of Array.from(tabs.children).entries()) {
        tab.setAttribute('aria-selected', String(i === index));
        tab.tabIndex = i === index ? 0 : -1;
        panels.get(groups[i][0]).hidden = i !== index;
      }
      root.closest('.content').scrollTop = 0;
    }

    groups.forEach(([name], index) => {
      const tab = node('button', 'tab', name);
      const panel = node('div', 'tab-panel');
      tab.id = 'tab-' + name;
      panel.id = 'panel-' + name;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', panel.id);
      panel.setAttribute('role', 'tabpanel');
      panel.setAttribute('aria-labelledby', tab.id);
      tab.addEventListener('click', () => activate(index));
      tab.addEventListener('keydown', (event) => {
        const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: groups.length - 1 }[event.key];
        if (next == null) return;
        event.preventDefault();
        event.stopPropagation();
        const i = (next + groups.length) % groups.length;
        activate(i);
        tabs.children[i].focus();
      });
      panels.set(name, panel);
      tabs.append(tab);
      root.append(panel);
    });
    activate(0);
    return panels;
  }

  function makeSection(spec, closed, onToggle) {
    const el = node('section', 'section');
    el.dataset.id = spec.id;
    const head = node('button', 'section-head');
    const title = titles[spec.id] || spec.title[0] + spec.title.slice(1).toLowerCase();
    const count = node('span', 'section-count');
    head.append(icon(icons[spec.id] || spec.id), title, count, icon('chevron'));
    const body = node('div', 'section-body');
    body.id = 'section-' + spec.id;
    head.setAttribute('aria-controls', body.id);
    function expand(open) {
      head.setAttribute('aria-expanded', String(open));
      body.hidden = !open;
    }
    expand(!closed.has(spec.id));
    head.addEventListener('click', () => {
      expand(body.hidden);
      if (body.hidden) closed.add(spec.id);
      else closed.delete(spec.id);
      onToggle?.();
    });
    el.append(head, body);
    return { el, body, count, rows: new Map() };
  }

  function copyButton(text, title) {
    const button = node('button', 'copyable');
    button.dataset.copy = text;
    button.title = title || 'Copy value';
    button.append(icon('copy', 14));
    return button;
  }

  // Patch the existing rows. Replacing the table on every tick loses focus,
  // text selections and the scroll position within long lists.
  function renderRows(section, rows) {
    const seen = new Set();
    rows.forEach((row, index) => {
      seen.add(row.key);
      let entry = section.rows.get(row.key);
      if (!entry || !!row.copy !== !!entry.el.dataset.copy) {
        entry?.el.remove();
        const el = row.copy ? copyButton(row.copy, row.title) : node('div', 'row');
        el.classList.add('row');
        const label = node('span', 'row-label');
        const value = node('span', 'row-value');
        el.prepend(label, value);
        entry = { el, label, value };
        section.rows.set(row.key, entry);
      }
      const before = section.body.children[index];
      if (before !== entry.el) section.body.insertBefore(entry.el, before || null);
      setText(entry.label, row.label);
      setText(entry.value, row.value);
      const cls = 'row-value ' + (row.tone || '');
      if (entry.value.className !== cls) entry.value.className = cls;
      if (entry.el.title !== (row.title || '')) entry.el.title = row.title || '';
      if (row.copy && entry.el.dataset.copy !== row.copy) entry.el.dataset.copy = row.copy;
    });
    for (const [key, entry] of section.rows) {
      if (seen.has(key)) continue;
      entry.el.remove();
      section.rows.delete(key);
    }
  }

  function renderCharts(section, charts) {
    for (const chart of charts) {
      let entry = section.rows.get(chart.key);
      if (!entry) {
        const el = node('div', 'chart');
        const spark = node('span', 'chart-spark');
        const value = node('span', 'chart-value');
        el.append(node('span', 'chart-label', chart.label), spark, value);
        section.body.append(el);
        entry = { spark, value };
        section.rows.set(chart.key, entry);
      }
      setText(entry.value, chart.value);
      const tone = chart.value === fmt.UNAVAILABLE ? 'dim' : chart.tone;
      if (entry.tone !== tone) {
        entry.tone = tone;
        entry.spark.className = 'chart-spark ' + (tone || '');
        entry.value.className = 'chart-value ' + (tone === 'bad' || tone === 'dim' ? tone : '');
      }
      // The window may have shifted even if the latest value is unchanged.
      const signature = chart.values.join(',');
      if (entry.signature === signature) continue;
      entry.signature = signature;
      entry.spark.replaceChildren(sparkline(chart.values, { width: 144, height: 20, fill: true }));
    }
  }

  function renderList(section, spec) {
    const signature = JSON.stringify(spec.items);
    if (signature === section.signature) return;
    section.signature = signature;
    const list = node('div', 'list');
    if (!spec.items.length) list.append(node('div', 'list-item dim', spec.emptyText || 'None'));
    for (const item of spec.items) {
      const row = item.copy ? copyButton(item.copy, item.title) : node('div', '');
      row.classList.add('list-item');
      if (item.tone) row.classList.add(item.tone);
      const middle = node('span', 'item-text', item.text);
      row.prepend(middle);
      if (item.left) row.prepend(node('span', 'item-left', item.left));
      if (item.right) middle.after(node('span', 'item-right', item.right));
      row.title = item.title || item.text;
      list.append(row);
    }
    section.body.replaceChildren(list);
  }

  class Sections {
    constructor({ tabs, root, alerts, closed, onToggle, onCopy }) {
      this.panels = navigation(tabs, root);
      this.alerts = alerts;
      this.closed = closed;
      this.onToggle = onToggle;
      this.rendered = new Map();
      const metrics = node('div', 'metrics');
      this.panels.get('Overview').append(metrics);
      this.updateMetrics = ui.highlights(metrics);
      root.addEventListener('click', (event) => {
        const button = event.target.closest('[data-copy]');
        if (button) onCopy(button.dataset.copy);
      });
    }

    render(view) {
      this.updateMetrics(view);
      const specs = new Map(view.sections.map((spec) => [spec.id, spec]));
      for (const [id, section] of this.rendered) {
        if (specs.has(id)) continue;
        section.el.remove();
        this.rendered.delete(id);
      }
      // An alert can arrive after the rest of the view, or while reading logs.
      // Its container always precedes the scrollable metrics.
      this.alerts.hidden = !specs.has('alerts');
      if (specs.has('alerts')) this.update(this.alerts, specs.get('alerts'));
      for (const [name, ids] of groups) {
        const panel = this.panels.get(name);
        for (const id of ids) {
          const spec = specs.get(id);
          if (spec) this.update(panel, spec);
        }
      }
    }

    update(parent, spec) {
      let section = this.rendered.get(spec.id);
      if (!section) {
        section = makeSection(spec, this.closed, this.onToggle);
        this.rendered.set(spec.id, section);
        parent.append(section.el);
      }
      setText(section.count, spec.count == null ? '' : String(spec.count));
      if (spec.rows) renderRows(section, spec.rows);
      else if (spec.charts) renderCharts(section, spec.charts);
      else if (spec.items) renderList(section, spec);
    }

    clear() {
      this.alerts.hidden = true;
      for (const section of this.rendered.values()) section.el.remove();
      this.rendered.clear();
    }
  }

  ui.Sections = Sections;
})();
