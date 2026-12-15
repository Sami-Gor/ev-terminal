import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE_PATH = require.resolve(path.join(HERE, '..', 'src', 'backend', 'services', 'NewsCorrelationEngine.js'));

/** Fresh module instance, simulating a server restart. */
function freshEngine() {
  delete require.cache[ENGINE_PATH];
  return require(ENGINE_PATH);
}

const CLOSING_BELL = {
  headline: 'Closing bell: battery names lead tape as a delivery beat lifts pure-plays — DEMO WIRE',
  summary: 'Advancers lead decliners into the finish; cell makers top the most-active board on the demo sample.',
};

/* Fix 4: impactScore was derived with Math.random(); it must be stable. */

test('the same headline always yields the same impactScore (repeated calls and fresh module loads)', () => {
  const first = freshEngine().enrichHeadline(CLOSING_BELL).impactScore;
  for (let i = 0; i < 20; i++) {
    assert.equal(freshEngine().enrichHeadline(CLOSING_BELL).impactScore, first);
  }
});

test('impactScore boost is derived deterministically from the text (char-code sum mod 2)', () => {
  const samples = [
    { headline: 'Tesla beats delivery estimates as EV gains extend', summary: 'Demo tape: TSLA higher.' },
    { headline: 'XPeng ADRs slide as demo delivery figures miss estimates — DEMO WIRE', summary: 'Demo tape: XPEV declines on a soft monthly figure; peers hold modest gains.' },
    { headline: 'Lithium slips as slower EV ramp tempers spot demand — DEMO WIRE', summary: 'Demo metals: carbonate offers ease and spodumene weakness returns on the desk.' },
    CLOSING_BELL,
    { headline: 'Midday macro calendar: little changed', summary: '' },
  ];
  const engine = freshEngine();
  for (const raw of samples) {
    const text = `${raw.headline} ${raw.summary || ''}`.toLowerCase();
    let sum = 0;
    for (let i = 0; i < text.length; i++) sum += text.charCodeAt(i);
    const r = engine.enrichHeadline(raw);
    const base = r.priority === 'High' ? 8 : r.priority === 'Medium' ? 5 : 3;
    const boost = r.sentiment === 'Neutral' ? 0 : sum % 2;
    const expected = Math.max(1, Math.min(10, base + boost));
    assert.equal(r.impactScore, expected, `impactScore for: ${raw.headline}`);
  }
});

test('impactScore golden values for known headlines', () => {
  const engine = freshEngine();
  assert.equal(engine.enrichHeadline({ headline: 'Tesla beats delivery estimates as EV gains extend', summary: 'Demo tape: TSLA higher.' }).impactScore, 5);
  assert.equal(engine.enrichHeadline({ headline: 'XPeng ADRs slide as demo delivery figures miss estimates — DEMO WIRE', summary: 'Demo tape: XPEV declines on a soft monthly figure; peers hold modest gains.' }).impactScore, 6);
  assert.equal(engine.enrichHeadline(CLOSING_BELL).impactScore, 9);
  assert.equal(engine.enrichHeadline({ headline: 'Midday macro calendar: little changed', summary: '' }).impactScore, 3);
});
