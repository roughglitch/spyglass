/* The toolbar popup has a short summary and a route to all diagnostics. */
(() => {
  const { ui, fmt } = globalThis.VPI;
  const summary = document.getElementById('summary');
  const grid = document.getElementById('summaryGrid');
  const alerts = document.getElementById('summaryAlerts');
  const open = document.getElementById('openSidePanel');
  open.prepend(ui.icon('panel'));
  open.addEventListener('click', ui.openPanel);
  const updateMetrics = ui.highlights(document.getElementById('metrics'));

  const rows = [
    ['video', 'rendered', 'Rendered size'],
    ['video', 'optimal', 'Optimal resolution'],
    ['playback', 'liveLatency', 'Live latency'],
    ['frames', 'decoded', 'Total frames'],
    ['video', 'codec', 'Video codec'],
    ['stream', 'drmShort', 'DRM'],
    ['network', 'throughput', 'Throughput'],
    ['network', 'cdn', 'CDN'],
  ].map(([section, key, label]) => {
    const el = ui.node('div', 'row');
    const value = ui.node('span', 'row-value');
    el.append(ui.node('span', 'row-label', label), value);
    grid.append(el);
    return (view, snapshot) => {
      const row = ui.reading(view, section, key);
      el.hidden = !row || (key === 'optimal' && !snapshot.ladder?.optimal);
      if (el.hidden) return;
      const text = key === 'cdn' ? snapshot.network.cdnProvider || snapshot.network.host || fmt.UNAVAILABLE : row.value;
      ui.setText(value, text);
      value.className = 'row-value ' + (row.tone || '');
      el.title = row.title || text;
    };
  });

  ui.start({
    popup: true,
    render({ view, snapshot }) {
      summary.hidden = false;
      const active = snapshot.alerts?.active || [];
      alerts.hidden = !active.length;
      alerts.dataset.tone = active[0]?.severity || '';
      ui.setText(alerts, active.map((a) => a.label + ' · ' + a.detail).join('\n'));
      updateMetrics(view);
      rows.forEach((update) => update(view, snapshot));
    },
    clear() {
      summary.hidden = alerts.hidden = true;
    },
  });
})();
