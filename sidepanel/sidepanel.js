/* Docked inspector. Chrome hides it in fullscreen, where the overlay takes over. */
(() => {
  const { ui } = globalThis.VPI;
  const tabs = document.getElementById('tabs');
  const root = document.getElementById('sections');
  const sections = new ui.Sections({
    tabs,
    root,
    alerts: document.getElementById('alertsBlock'),
    closed: new Set(['drm']),
    onCopy: ui.copyValue,
  });

  ui.start({
    render({ view }) {
      tabs.hidden = root.hidden = false;
      sections.render(view);
    },
    clear() {
      tabs.hidden = root.hidden = true;
      sections.clear();
    },
  });
})();
