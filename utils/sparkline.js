/**
 * Tiny inline-SVG sparklines, shared by the overlay and the side panel.
 *
 * A single number hides transient dips, which is most of what live debugging is
 * about — a 40 ms buffer collapse and a steady 14 s buffer both read "14 s" if
 * you only sample the present.
 */
(() => {
  const VPI = (globalThis.VPI = globalThis.VPI || {});
  if (VPI.sparkline) return;

  const SVG_NS = 'http://www.w3.org/2000/svg';

  /**
   * @param {number[]} values oldest → newest; null/undefined entries are gaps
   * @param {{width?:number, height?:number, max?:number, color?:string, fill?:boolean}} options
   * @returns {SVGElement}
   */
  function sparkline(values, options = {}) {
    const width = options.width || 96;
    const height = options.height || 16;
    const color = options.color || 'currentColor';

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.style.display = 'block';
    svg.style.overflow = 'visible';
    // The viewBox keeps the coordinate system; stretching to the container means
    // the graph uses whatever width the panel or overlay actually has.
    svg.style.width = '100%';

    const usable = (values || []).filter((v) => Number.isFinite(v));
    if (usable.length < 2) return svg;

    // Scale to the window's own peak unless a fixed ceiling is given, so a
    // sparkline stays readable regardless of the metric's magnitude.
    const peak = options.max != null ? options.max : Math.max(...usable);
    const max = peak > 0 ? peak : 1;
    const stepX = width / Math.max(1, values.length - 1);
    const y = (value) => height - Math.max(0, Math.min(1, value / max)) * (height - 1) - 0.5;

    // Break the line at gaps rather than interpolating through missing samples.
    const runs = [];
    let run = [];
    values.forEach((value, index) => {
      if (Number.isFinite(value)) run.push(`${(index * stepX).toFixed(2)},${y(value).toFixed(2)}`);
      else if (run.length) {
        runs.push(run);
        run = [];
      }
    });
    if (run.length) runs.push(run);

    if (options.fill) {
      for (const points of runs) {
        if (points.length < 2) continue;
        const first = points[0].split(',')[0];
        const last = points[points.length - 1].split(',')[0];
        const area = document.createElementNS(SVG_NS, 'polygon');
        area.setAttribute('points', `${first},${height} ${points.join(' ')} ${last},${height}`);
        area.setAttribute('fill', color);
        area.setAttribute('opacity', '0.18');
        svg.appendChild(area);
      }
    }

    for (const points of runs) {
      // A run of one sample cannot be a line; draw it as a dot so a lone
      // reading between gaps is still visible rather than silently dropped.
      if (points.length === 1) {
        const [cx, cy] = points[0].split(',');
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('cx', cx);
        dot.setAttribute('cy', cy);
        dot.setAttribute('r', '1');
        dot.setAttribute('fill', color);
        svg.appendChild(dot);
        continue;
      }
      const line = document.createElementNS(SVG_NS, 'polyline');
      line.setAttribute('points', points.join(' '));
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke', color);
      line.setAttribute('stroke-width', '1');
      line.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(line);
    }

    return svg;
  }

  VPI.sparkline = sparkline;
})();
