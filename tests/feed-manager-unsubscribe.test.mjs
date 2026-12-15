import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import WebSocket from 'ws';
import app from '../src/backend/app.js';
import feedManager from '../src/backend/websocket/feed-manager.js';
import config from '../src/backend/config/index.js';

/* Fix 2: globalSubscriptions must only contain symbols that at least one
 * connected client still watches, including after an explicit unsubscribe. */

const ORIGIN = config.ALLOWED_ORIGINS[0];

let server;
let baseUrl;
let wsUrl;

before(async () => {
  server = http.createServer(app);
  feedManager.init(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
});

function openClient() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { Origin: ORIGIN } });
    ws.once('open', () => resolve(ws));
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

function send(ws, msg) {
  ws.send(JSON.stringify(msg));
}

function waitMessage(ws, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error('timeout waiting for ws message'));
    }, timeoutMs);
    function onMsg(raw) {
      let m;
      try { m = JSON.parse(raw.toString()); } catch (e) { return; }
      if (predicate(m)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(m);
      }
    }
    ws.on('message', onMsg);
  });
}

async function statusSubscribed() {
  const res = await fetch(`${baseUrl}/api/status`);
  assert.equal(res.status, 200);
  const body = await res.json();
  return body.subscribed;
}

async function waitUntil(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for condition');
    await new Promise(r => setTimeout(r, 10));
  }
}

test('unsubscribe removes a symbol from globalSubscriptions only when no client still watches it', async () => {
  const a = await openClient();
  const b = await openClient();
  try {
    const aSub = waitMessage(a, m => m.type === 'subscribed' && m.symbols.includes('TSLA'));
    send(a, { type: 'subscribe', symbols: ['TSLA'] });
    await aSub;
    const bSub = waitMessage(b, m => m.type === 'subscribed' && m.symbols.includes('TSLA'));
    send(b, { type: 'subscribe', symbols: ['TSLA'] });
    await bSub;

    assert.ok(feedManager.subscribedSymbols().includes('TSLA'));
    assert.ok((await statusSubscribed()).includes('TSLA'));

    const aUnsub = waitMessage(a, m => m.type === 'unsubscribed' && m.symbols.includes('TSLA'));
    send(a, { type: 'unsubscribe', symbols: ['TSLA'] });
    await aUnsub;

    assert.ok(feedManager.subscribedSymbols().includes('TSLA'), 'B still subscribes to TSLA');
    assert.ok((await statusSubscribed()).includes('TSLA'), '/api/status keeps TSLA while B watches it');

    const bUnsub = waitMessage(b, m => m.type === 'unsubscribed' && m.symbols.includes('TSLA'));
    send(b, { type: 'unsubscribe', symbols: ['TSLA'] });
    await bUnsub;

    assert.equal(feedManager.subscribedSymbols().includes('TSLA'), false, 'nobody watches TSLA anymore');
    assert.equal((await statusSubscribed()).includes('TSLA'), false, '/api/status drops orphaned TSLA');
  } finally {
    await Promise.all([closeClient(a), closeClient(b)]);
    await waitUntil(() => feedManager.clientCount() === 0);
  }
});

test('disconnecting the last watching client prunes globalSubscriptions', async () => {
  const a = await openClient();
  const b = await openClient();
  try {
    const aSub = waitMessage(a, m => m.type === 'subscribed' && m.symbols.includes('RIVN'));
    send(a, { type: 'subscribe', symbols: ['RIVN'] });
    await aSub;
    const bSub = waitMessage(b, m => m.type === 'subscribed' && m.symbols.includes('RIVN'));
    send(b, { type: 'subscribe', symbols: ['RIVN'] });
    await bSub;

    assert.ok(feedManager.subscribedSymbols().includes('RIVN'));

    await closeClient(a);
    await waitUntil(() => feedManager.clientCount() === 1);
    assert.ok(feedManager.subscribedSymbols().includes('RIVN'), 'B still watches RIVN');

    await closeClient(b);
    await waitUntil(() => feedManager.clientCount() === 0);
    assert.equal(feedManager.subscribedSymbols().includes('RIVN'), false);
    assert.equal((await statusSubscribed()).includes('RIVN'), false);
  } finally {
    await Promise.all([closeClient(a), closeClient(b)]);
  }
});
