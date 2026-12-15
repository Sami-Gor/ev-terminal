import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chartRenderSignature, shouldRenderChart } from '../src/frontend/utils/chart-render-guard.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

function bars(n = 60) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + i;
    out.push({ o: c - 1, h: c + 1, l: c - 2, c, v: 1000 + i });
  }
  return out;
}

function baseState(overrides = {}) {
  return {
    symbol: 'TSLA',
    timeframe: 'single',
    hist: bars(),
    mtf: { '4h': null, '15m': null },
    cross: 59,
    pinned: null,
    structure: true,
    prevClose: 99,
    r52: [80, 140],
    risk: { sym: 'TSLA', bal: 10000, pct: 1, entry: 159, sl: 150, atrMult: 1.5, atr: 6 },
    highContrast: false,
    ...overrides,
  };
}

/** Mimics renderChart(): redraw only when shouldRenderChart() says so. */
function redrawGate() {
  let last = null;
  let redraws = 0;
  return {
    update(state) {
      const sig = chartRenderSignature(state);
      if (shouldRenderChart(last, sig)) {
        last = sig;
        redraws++;
        return true;
      }
      return false;
    },
    get redraws() { return redraws; },
  };
}

/* Task 2: input events with unchanged symbol/timeframe/data must not redraw. */

test('repeated events with unchanged symbol, timeframe and data do not trigger a redraw', () => {
  const gate = redrawGate();
  assert.equal(gate.update(baseState()), true, 'initial render always happens');
  for (let i = 0; i < 20; i++) {
    assert.equal(gate.update(baseState()), false, `repeated event #${i + 1} must not redraw`);
  }
  assert.equal(gate.redraws, 1);
});

test('unrelated typing / input state is ignored by the chart signature', () => {
  const gate = redrawGate();
  gate.update(baseState());

  // Typing in the ticker search / tracker inputs / hover state: none of this
  // is chart input, so the signature stays identical.
  const noisy = {
    ...baseState(),
    searchQuery: 'tsla',
    inputValue: '10000',
    hoveredRow: 'TSLA',
    activeElement: 'tk-search',
  };
  assert.equal(gate.update(noisy), false);

  // Risk-toolbar input event that parses to the same values (e.g. invalid/empty
  // text keeps the previous value) changes nothing -> no redraw.
  const sameRisk = baseState();
  sameRisk.risk = { ...sameRisk.risk };
  assert.equal(gate.update(sameRisk), false);

  // Escape with nothing pinned is a no-op (pinned was already null).
  assert.equal(gate.update(baseState({ pinned: null })), false);

  assert.equal(gate.redraws, 1);
});

test('a real symbol, timeframe or data change does trigger a redraw', () => {
  const gate = redrawGate();
  gate.update(baseState());

  // Selected symbol change
  assert.equal(gate.update(baseState({ symbol: 'RIVN' })), true);

  // Timeframe / view mode change (single -> MTF)
  assert.equal(gate.update(baseState({ symbol: 'RIVN', timeframe: 'mtf' })), true);

  // Underlying daily data change
  const changedBars = bars();
  changedBars[59].c += 1.5;
  changedBars[59].h += 1.5;
  assert.equal(gate.update(baseState({ symbol: 'RIVN', timeframe: 'mtf', hist: changedBars })), true);

  // Underlying data length change (new bar)
  assert.equal(gate.update(baseState({ symbol: 'RIVN', timeframe: 'mtf', hist: bars(61) })), true);

  // MTF series arrival (pending null -> bars)
  assert.equal(gate.update(baseState({
    symbol: 'RIVN',
    timeframe: 'mtf',
    mtf: { '4h': [{ o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }], '15m': null },
  })), true);

  // MTF series becoming empty ([] vs pending null) is still a visible change
  assert.equal(gate.update(baseState({
    symbol: 'RIVN',
    timeframe: 'mtf',
    mtf: { '4h': [], '15m': null },
  })), true);

  assert.equal(gate.redraws, 7);
});

test('intentional chart interaction changes still redraw (behavior preserved)', () => {
  const gate = redrawGate();
  const s = baseState();
  gate.update(s);
  assert.equal(gate.update({ ...s, cross: 58 }), true, 'crosshair move');
  assert.equal(gate.update({ ...s, cross: 58, pinned: 58 }), true, 'inspector pin');
  assert.equal(gate.update({ ...s, cross: 58, pinned: 58, structure: false }), true, 'structure overlay toggle');
  assert.equal(gate.update({ ...s, cross: 58, pinned: 58, structure: false, risk: { ...s.risk, entry: 160 } }), true, 'risk entry edit');
  assert.equal(gate.update({ ...s, cross: 58, pinned: 58, structure: false, risk: { ...s.risk, entry: 160 }, highContrast: true }), true, 'palette toggle');
  assert.equal(gate.redraws, 6);
});

test('focus-chart renders through the guard and ignores keydown while typing in inputs', () => {
  const SRC = fs.readFileSync(path.join(ROOT, 'src', 'frontend', 'components', 'focus-chart.js'), 'utf8');
  assert.match(SRC, /shouldRenderChart\(lastRenderSignature, signature\)/);
  assert.match(SRC, /chartRenderSignature\(/);
  assert.match(SRC, /import \{ chartRenderSignature, shouldRenderChart \} from '\.\.\/utils\/chart-render-guard\.mjs'/);
  assert.match(SRC, /tag === 'INPUT' \|\| tag === 'TEXTAREA' \|\| tag === 'SELECT'/);
  assert.match(SRC, /isContentEditable/);
  // MTF cache is keyed by "SYM|timeframe" — the signature must read that key.
  assert.match(SRC, /mtf: \{ '4h': mtfCache\[sym \+ '\|4h'\], '15m': mtfCache\[sym \+ '\|15m'\] \}/);
});
