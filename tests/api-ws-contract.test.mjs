import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import WebSocket from 'ws';

/* Contract tests for the public simulated REST + WebSocket surface.
 * Config is evaluated when the modules load, so force public mode first. */
const ENV_KEYS = ['DISTRIBUTION_MODE', 'POLYGON_API_KEY', 'FMP_API_KEY'];
const savedEnv = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
process.env.DISTRIBUTION_MODE = 'public';
delete process.env.POLYGON_API_KEY;
delete process.env.FMP_API_KEY;

const app = (await import('../src/backend/app.js')).default;
const feedManager = (await import('../src/backend/websocket/feed-manager.js')).default;
const config = (await import('../src/backend/config/index.js')).default;
const marketData = (await import('../src/backend/services/market-data.js')).default;

const ORIGIN = config.ALLOWED_ORIGINS[0];

const STATUS_KEYS = ['dataMode', 'defaultUniverse', 'distributionMode', 'mode', 'provider', 'subscribed', 'wsClients'];
const MARKET_KEYS = ['meta', 'tickers', 'updatedAt', 'vehicles'];
const META_KEYS = ['attempts', 'failures', 'lastError', 'mode'];
const TICKER_KEYS = ['change', 'name', 'percentChange', 'price', 'symbol', 'volume'];
const VEHICLE_KEYS = ['batteryTempC', 'chargingKw', 'model', 'motorTempC', 'odometerKm', 'rangeKm', 'socPct', 'status', 'vehicleId'];
const QUOTE_KEYS = ['change', 'name', 'percentChange', 'price', 'profile', 'provider', 'sectorHint', 'symbol', 'volume'];
const TICK_KEYS = ['change', 'percentChange', 'price', 'symbol', 'type', 'volume'];
const UNIVERSE = ['TSLA', 'RIVN', 'LCID', 'NIO', 'XPEV', 'LI', 'PSNY', 'BYDDY', '300750.SZ', '3931.HK', 'PCRFY', '373220.KS', 'ALB'];

let server;
let baseUrl;
let wsUrl;
let stopPolling;

before(async () => {
  server = http.createServer(app);
  feedManager.init(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}`;
  // Immediate simulated poll populates the market cache (public/mock mode).
  stopPolling = marketData.startPolling(60000);
});

after(async () => {
  if (typeof stopPolling === 'function') stopPolling();
  await new Promise(resolve => server.close(resolve));
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function getJson(path) {
  const res = await fetch(baseUrl + path);
  const body = await res.json();
  return { status: res.status, body };
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitUntil(fn, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition');
    await delay(10);
  }
}

function closeClient(ws) {
  return new Promise(resolve => {
    if (ws.readyState === 3) return resolve();
    ws.once('close', resolve);
    ws.close();
  });
}

/* ---------------- REST ---------------- */

test('GET /api/status pins the public simulated contract', async () => {
  const { status, body } = await getJson('/api/status');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), STATUS_KEYS);
  assert.equal(body.distributionMode, 'public');
  assert.equal(body.provider, 'demo');
  assert.equal(body.mode, 'simulated');
  assert.equal(body.dataMode, 'simulated');
  assert.equal(typeof body.wsClients, 'number');
  assert.ok(Number.isInteger(body.wsClients) && body.wsClients >= 0);
  assert.ok(Array.isArray(body.subscribed));
  assert.ok(body.subscribed.every(s => typeof s === 'string'));
  assert.ok(Array.isArray(body.defaultUniverse));
  assert.deepEqual(body.defaultUniverse, UNIVERSE);
});

test('GET /api/market pins the snapshot, ticker row and vehicle contracts', async () => {
  const { status, body } = await getJson('/api/market');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), MARKET_KEYS);
  assert.equal(typeof body.updatedAt, 'string');
  assert.ok(Number.isFinite(Date.parse(body.updatedAt)));

  assert.ok(Array.isArray(body.tickers));
  assert.equal(body.tickers.length, UNIVERSE.length);
  assert.ok(Array.isArray(body.vehicles));
  assert.equal(body.vehicles.length, 6);

  assert.deepEqual(Object.keys(body.meta).sort(), META_KEYS);
  assert.equal(body.meta.mode, 'mock');
  assert.equal(typeof body.meta.attempts, 'number');
  assert.equal(typeof body.meta.failures, 'number');
  assert.ok(body.meta.lastError === null || typeof body.meta.lastError === 'string');

  for (const t of body.tickers) {
    assert.deepEqual(Object.keys(t).sort(), TICKER_KEYS, `ticker keys for ${t.symbol}`);
    assert.equal(typeof t.symbol, 'string');
    assert.ok(t.symbol.length > 0);
    assert.equal(typeof t.name, 'string');
    assert.ok(t.name.length > 0);
    for (const k of ['price', 'change', 'percentChange', 'volume']) {
      assert.equal(typeof t[k], 'number', `${t.symbol}.${k} must be a number`);
      assert.ok(Number.isFinite(t[k]), `${t.symbol}.${k} must be finite`);
    }
    assert.equal('prevClose' in t, false, 'prevClose is internal and must not leak');
    assert.equal('previousClose' in t, false, 'previousClose is not part of the ticker row');
  }

  for (const v of body.vehicles) {
    assert.deepEqual(Object.keys(v).sort(), VEHICLE_KEYS);
  }
});

test('GET /api/quote/TSLA pins the valid quote contract', async () => {
  const { status, body } = await getJson('/api/quote/TSLA');
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), QUOTE_KEYS);
  assert.equal(body.symbol, 'TSLA');
  assert.equal(typeof body.name, 'string');
  assert.ok(body.name.length > 0);
  for (const k of ['price', 'change', 'percentChange', 'volume']) {
    assert.equal(typeof body[k], 'number', `${k} must be a number`);
    assert.ok(Number.isFinite(body[k]), `${k} must be finite`);
  }
  assert.equal(typeof body.sectorHint, 'string');
  assert.equal(body.provider, 'demo');
  assert.equal(typeof body.profile, 'object');
  assert.ok(body.profile !== null && !Array.isArray(body.profile));
});

test('GET /api/quote/:invalid returns the sanitized error envelope', async () => {
  const { status, body } = await getJson('/api/quote/BAD%21');
  assert.equal(status, 400);
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(typeof body.error, 'string');
  assert.equal(body.error, 'Invalid symbol');
});

/* ---------------- WebSocket ---------------- */

test('WebSocket ack, tick and error frame shapes are pinned', async () => {
  const inbox = [];
  const ws = new WebSocket(wsUrl, { headers: { Origin: ORIGIN } });
  ws.on('message', raw => {
    try { inbox.push(JSON.parse(raw.toString())); } catch (e) { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  try {
    ws.send(JSON.stringify({ type: 'subscribe', symbols: ['TSLA'] }));

    const subscribed = await waitUntil(() => inbox.find(m => m.type === 'subscribed'));
    assert.deepEqual(Object.keys(subscribed).sort(), ['symbols', 'type']);
    assert.equal(subscribed.type, 'subscribed');
    assert.deepEqual(subscribed.symbols, ['TSLA']);

    // Snapshot tick for the newly subscribed symbol arrives after the ack.
    const subIdx = inbox.indexOf(subscribed);
    await waitUntil(() => inbox.slice(subIdx + 1).find(m => m.type === 'tick' && m.symbol === 'TSLA'));

    // Every tick frame observed (connect snapshot + subscribe snapshot) is pinned.
    const ticks = inbox.filter(m => m.type === 'tick');
    assert.ok(ticks.length >= 1, 'expected at least one tick frame');
    for (const tick of ticks) {
      assert.deepEqual(Object.keys(tick).sort(), TICK_KEYS);
      assert.equal(tick.type, 'tick');
      assert.equal(typeof tick.symbol, 'string');
      assert.ok(tick.symbol.length > 0);
      for (const k of ['price', 'change', 'percentChange', 'volume']) {
        assert.equal(typeof tick[k], 'number', `${tick.symbol}.${k} must be a number`);
        assert.ok(Number.isFinite(tick[k]), `${tick.symbol}.${k} must be finite`);
      }
    }

    ws.send(JSON.stringify({ type: 'unsubscribe', symbols: ['TSLA'] }));
    const unsubscribed = await waitUntil(() => inbox.find(m => m.type === 'unsubscribed'));
    assert.deepEqual(Object.keys(unsubscribed).sort(), ['symbols', 'type']);
    assert.equal(unsubscribed.type, 'unsubscribed');
    assert.deepEqual(unsubscribed.symbols, ['TSLA']);

    ws.send(JSON.stringify({ type: 'not-a-real-message' }));
    const errorFrame = await waitUntil(() => inbox.find(m => m.type === 'error'));
    assert.deepEqual(Object.keys(errorFrame).sort(), ['error', 'type']);
    assert.equal(errorFrame.type, 'error');
    assert.equal(typeof errorFrame.error, 'string');
  } finally {
    await closeClient(ws);
    await waitUntil(() => feedManager.clientCount() === 0);
  }
});
