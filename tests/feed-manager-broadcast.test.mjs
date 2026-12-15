import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import WebSocket from 'ws';
import app from '../src/backend/app.js';
import feedManager from '../src/backend/websocket/feed-manager.js';
import cache from '../src/backend/services/market-cache.js';
import config from '../src/backend/config/index.js';

/* Fix 3: dirty-symbol broadcast, backpressure, and subscribe snapshot scope. */

const ORIGIN = config.ALLOWED_ORIGINS[0];
const TICK_KEYS = ['change', 'percentChange', 'price', 'symbol', 'type', 'volume'];

let server;
let wsUrl;

before(async () => {
  server = http.createServer(app);
  feedManager.init(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  wsUrl = `ws://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
});

function ticker(symbol, price) {
  return { symbol, name: symbol, price, change: 0, percentChange: 0, volume: 1000 };
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitUntil(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition');
    await delay(10);
  }
}

function openRecorder() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { Origin: ORIGIN } });
    const messages = [];
    ws.on('message', raw => {
      try { messages.push(JSON.parse(raw.toString())); } catch (e) { /* ignore */ }
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', reject);
  });
}

function closeClient(ws) {
  return new Promise(resolve => {
    if (ws.readyState === 3) return resolve();
    ws.once('close', resolve);
    ws.close();
  });
}

async function cleanup(ws) {
  await closeClient(ws);
  await waitUntil(() => feedManager.clientCount() === 0);
}

/* ---------------- unit: safeSend backpressure / failure ---------------- */

test('safeSend skips the send when bufferedAmount is above 64 KB and does not close the client', () => {
  let sent = 0;
  let terminated = 0;
  const fake = {
    readyState: 1,
    bufferedAmount: 64 * 1024 + 1,
    send() { sent++; },
    terminate() { terminated++; },
  };
  feedManager.safeSend(fake, { type: 'tick', symbol: 'TSLA', price: 1, change: 0, percentChange: 0, volume: 1 });
  assert.equal(sent, 0, 'no send above the buffer threshold');
  assert.equal(terminated, 0, 'backpressure must not terminate the client');
});

test('safeSend still sends when bufferedAmount is at or below 64 KB', () => {
  const payloads = [];
  const fake = {
    readyState: 1,
    bufferedAmount: 64 * 1024,
    send(s) { payloads.push(s); },
    terminate() {},
  };
  feedManager.safeSend(fake, { type: 'tick', symbol: 'TSLA' });
  assert.equal(payloads.length, 1);
  assert.deepEqual(JSON.parse(payloads[0]), { type: 'tick', symbol: 'TSLA' });
});

test('safeSend terminates the socket after a send failure', () => {
  let terminated = 0;
  const fake = {
    readyState: 1,
    bufferedAmount: 0,
    send() { throw new Error('send failed'); },
    terminate() { terminated++; },
  };
  feedManager.safeSend(fake, { type: 'tick' });
  assert.equal(terminated, 1);
});

/* ---------------- integration: dirty broadcast ---------------- */

test('flush re-sends only symbols whose tick fields changed', async () => {
  cache.applyMarketSnapshot([ticker('TSLA', 100), ticker('RIVN', 50)], []);
  const { ws, messages } = await openRecorder();
  try {
    // initial connect snapshot: full board (unchanged behaviour)
    await waitUntil(() => messages.filter(m => m.type === 'tick').length >= 2);
    const connectSymbols = messages.filter(m => m.type === 'tick').map(m => m.symbol).sort();
    assert.deepEqual(connectSymbols, ['RIVN', 'TSLA'], 'connect snapshot sends the full board');

    ws.send(JSON.stringify({ type: 'subscribe', symbols: ['TSLA', 'RIVN'] }));
    await waitUntil(() => messages.some(m => m.type === 'subscribed') && messages.filter(m => m.type === 'tick').length >= 4);
    await delay(60);

    const base = messages.length;
    const baseRivn = messages.filter(m => m.type === 'tick' && m.symbol === 'RIVN').length;

    // identical snapshot: no tick fields changed -> no frames
    cache.applyMarketSnapshot([ticker('TSLA', 100), ticker('RIVN', 50)], []);
    await delay(120);
    assert.equal(messages.length, base, 'unchanged symbols are not re-sent');

    // only TSLA changes -> only TSLA is broadcast
    cache.applyMarketSnapshot([ticker('TSLA', 101), ticker('RIVN', 50)], []);
    await waitUntil(() => messages.length > base);
    await delay(80);
    const newTicks = messages.slice(base).filter(m => m.type === 'tick');
    assert.equal(newTicks.length, 1, 'only the changed symbol is sent');
    assert.equal(newTicks[0].symbol, 'TSLA');
    assert.equal(newTicks[0].price, 101);
    assert.deepEqual(Object.keys(newTicks[0]).sort(), TICK_KEYS);
    assert.equal(messages.filter(m => m.type === 'tick' && m.symbol === 'RIVN').length, baseRivn);
  } finally {
    await cleanup(ws);
  }
});

test('re-subscribing to an already subscribed symbol does not duplicate its tick', async () => {
  cache.applyMarketSnapshot([ticker('TSLA', 101), ticker('RIVN', 50)], []);
  const { ws, messages } = await openRecorder();
  try {
    ws.send(JSON.stringify({ type: 'subscribe', symbols: ['TSLA'] }));
    await waitUntil(() => messages.some(m => m.type === 'subscribed'));
    await delay(100);
    const tslaBase = messages.filter(m => m.type === 'tick' && m.symbol === 'TSLA').length;
    assert.ok(tslaBase >= 1, 'first subscribe delivers the TSLA snapshot tick');

    ws.send(JSON.stringify({ type: 'subscribe', symbols: ['TSLA'] }));
    await waitUntil(() => messages.filter(m => m.type === 'subscribed').length >= 2);
    await delay(120);
    const tslaAfter = messages.filter(m => m.type === 'tick' && m.symbol === 'TSLA').length;
    assert.equal(tslaAfter, tslaBase, 're-subscribe must not resend the TSLA tick');
  } finally {
    await cleanup(ws);
  }
});

test('live ticks coalesce into one flush and only dirty symbols are broadcast', async () => {
  cache.applyMarketSnapshot([ticker('TSLA', 101), ticker('RIVN', 50)], []);
  const { ws, messages } = await openRecorder();
  try {
    ws.send(JSON.stringify({ type: 'subscribe', symbols: ['TSLA', 'RIVN'] }));
    await waitUntil(() => messages.some(m => m.type === 'subscribed'));
    await delay(100);

    const base = messages.length;
    const baseRivn = messages.filter(m => m.type === 'tick' && m.symbol === 'RIVN').length;
    cache.ingestLiveTick('TSLA', 102, 10);
    cache.ingestLiveTick('TSLA', 103, 10);

    await waitUntil(() => messages.length > base, 1500);
    await delay(100);
    const newTicks = messages.slice(base).filter(m => m.type === 'tick');
    assert.equal(newTicks.length, 1, 'one coalesced tick per dirty symbol per flush');
    assert.equal(newTicks[0].symbol, 'TSLA');
    assert.equal(newTicks[0].price, 103);
    assert.deepEqual(Object.keys(newTicks[0]).sort(), TICK_KEYS);
    assert.equal(messages.filter(m => m.type === 'tick' && m.symbol === 'RIVN').length, baseRivn,
      'unchanged RIVN is not re-sent');
  } finally {
    await cleanup(ws);
  }
});
