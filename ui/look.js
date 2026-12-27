/* Theme and text size, shared by the extension pages and the overlay. */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  const LIGHT = ['brass','chart','sea-glass','coral','lilac','rose','sand','sky','moss','paper','slate','citrus'];
  const DARK = ['midnight','abyss','lantern','forest','plum','ember','graphite','oled','nebula','wine','terminal','nord'];
  // Rotation is picked from the clock, so panel, popup and overlay agree.
  const theme = (s) => {
    const chosen = s?.theme || 'system';
    if (!s?.rotate) return chosen;
    const dark = chosen === 'system' ? matchMedia('(prefers-color-scheme: dark)').matches : DARK.includes(chosen);
    const list = dark ? DARK : LIGHT;
    // Count from when the timer was set, so setting it never switches the theme.
    const steps = Math.floor((Date.now() - (s.rotateFrom || 0)) / 1000 / s.rotate);
    return steps > 0 ? list[(list.indexOf(chosen) + steps) % list.length] : chosen;
  };
  const apply = (s) => {
    const root = document.documentElement;
    root.dataset.theme = theme(s);
    root.dataset.font = s?.font || 'default';
    root.style.zoom = s?.textScale || 1;
  };
  VPI.look = { theme, apply };
  // Extension pages only: apply the cached choice before the first paint.
  if (location.protocol === 'chrome-extension:') {
    try {
      const data = localStorage.getItem('vpi:fontData');
      if (data) {
        // A font built from bytes is ready at once, so it is there for the first paint.
        const bytes = Uint8Array.from(atob(data.split(',')[1]), (c) => c.charCodeAt(0));
        document.fonts.add((VPI.look.face = new FontFace('SpyglassCustom', bytes)));
      }
    } catch { /* unreadable cache: app.js loads the font from storage */ }
    try {
      const cached = JSON.parse(localStorage.getItem('vpi:look'));
      if (cached) apply(cached);
    } catch { /* no cache yet */ }
  }
})();
