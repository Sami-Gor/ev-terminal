/**
 * chart-render-guard.mjs — pure redraw detection for the focus chart.
 *
 * renderChart() is invoked from many event paths: history/quote loads, live
 * tick flushes, focus clicks, keyboard navigation, risk-toolbar input events
 * and theme toggles. Most of those events arrive without changing anything
 * the chart draws. This module reduces the chart's drawing inputs to a
 * string signature so the caller can skip redundant SVG rebuilds.
 */

/** Digest of a bar series: length plus field sums (detects real data changes). */
function seriesDigest(bars) {
  if (bars === null) return 'pending';
  if (!Array.isArray(bars)) return 'none';
  if (!bars.length) return 'empty';
  let o = 0, c = 0, h = 0, l = 0, v = 0;
  for (const b of bars) {
    o += Number.isFinite(b.o) ? b.o : 0;
    c += Number.isFinite(b.c) ? b.c : 0;
    h += Number.isFinite(b.h) ? b.h : 0;
    l += Number.isFinite(b.l) ? b.l : 0;
    v += Number.isFinite(b.v) ? b.v : 0;
  }
  return `${bars.length}:${o.toFixed(4)}:${c.toFixed(4)}:${h.toFixed(4)}:${l.toFixed(4)}:${v.toFixed(4)}`;
}

/**
 * Signature of everything the focus chart draws: selected symbol, view
 * timeframe/mode, underlying chart data (daily bars + MTF series), explicit
 * chart interaction state (crosshair, pinned bar, structure overlay, risk
 * levels) and the active palette.
 */
export function chartRenderSignature(state) {
  const s = state || {};
  const risk = s.risk || {};
  const mtf = s.mtf || {};
  return [
    s.symbol || '',
    s.timeframe || 'single',
    seriesDigest(s.hist),
    seriesDigest(mtf['4h']),
    seriesDigest(mtf['15m']),
    s.cross == null ? '' : s.cross,
    s.pinned == null ? '' : s.pinned,
    s.structure ? '1' : '0',
    s.prevClose == null ? '' : s.prevClose,
    Array.isArray(s.r52) ? s.r52.join(',') : '',
    risk.sym || '',
    risk.bal == null ? '' : risk.bal,
    risk.pct == null ? '' : risk.pct,
    risk.entry == null ? '' : risk.entry,
    risk.sl == null ? '' : risk.sl,
    risk.atrMult == null ? '' : risk.atrMult,
    risk.atr == null ? '' : risk.atr,
    s.highContrast ? 'hc' : 'std',
  ].join('|');
}

/** True only when the rendered inputs differ from the previous render. */
export function shouldRenderChart(prevSignature, nextSignature) {
  return prevSignature !== nextSignature;
}
