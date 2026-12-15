import { test } from 'node:test';
import assert from 'node:assert/strict';

import cache from '../src/backend/services/market-cache.js';
import * as polygon from '../src/backend/providers/polygon-provider.js';
import * as fmp from '../src/backend/providers/fmp-provider.js';
import * as mockTelemetry from '../src/backend/services/mock-telemetry.js';

/* Fix 1: previousClose must reach the cached ticker (as internal `prevClose`)
 * so live ticks measure change against the day reference instead of drifting
 * to zero against the previous tick; it must never leak to clients. */

test('applyMarketSnapshot stores previousClose as internal prevClose and strips it from snapshots', () => {
  cache.applyMarketSnapshot([
    { symbol: 'PC1', name: 'PC1', price: 100, previousClose: 100, change: 0, percentChange: 0, volume: 1000 },
    { symbol: 'PC2', name: 'PC2', price: 50, change: 0, percentChange: 0, volume: 100 },
  ], []);

  const row1 = cache.marketCache.tickers.find(t => t.symbol === 'PC1');
  assert.equal(row1.prevClose, 100, 'previousClose is stored under the name ingestLiveTick reads');
  assert.equal('previousClose' in row1, false, 'provider field name is not kept on the cache row');

  const row2 = cache.marketCache.tickers.find(t => t.symbol === 'PC2');
  assert.equal('prevClose' in row2, false, 'no previousClose supplied -> no prevClose stored');

  const snapshot = cache.getCachedMarketData();
  for (const t of snapshot.tickers) {
    assert.equal('prevClose' in t, false, 'prevClose must not appear in /api/market output');
    assert.equal('previousClose' in t, false);
  }
});

test('live tick after a snapshot with prevClose=100 and price 101 gives change=1, percentChange=1', () => {
  cache.applyMarketSnapshot([
    { symbol: 'LIVE1', name: 'LIVE1', price: 100, previousClose: 100, change: 0, percentChange: 0, volume: 1000 },
  ], []);

  cache.ingestLiveTick('LIVE1', 101, 10);
  const row = cache.marketCache.tickers.find(t => t.symbol === 'LIVE1');
  assert.equal(row.price, 101);
  assert.equal(row.change, 1);
  assert.equal(row.percentChange, 1);
  assert.equal(row.volume, 1010);
});

test('successive live ticks do not decay change or percentChange', () => {
  cache.applyMarketSnapshot([
    { symbol: 'LIVE2', name: 'LIVE2', price: 100, previousClose: 100, change: 0, percentChange: 0, volume: 0 },
  ], []);

  const expected = [
    [101, 1, 1],
    [102, 2, 2],
    [99.5, -0.5, -0.5],
    [100.25, 0.25, 0.25],
  ];
  for (const [price, change, percentChange] of expected) {
    cache.ingestLiveTick('LIVE2', price, 1);
    const row = cache.marketCache.tickers.find(t => t.symbol === 'LIVE2');
    assert.equal(row.price, price);
    assert.equal(row.change, change, `change for trade price ${price}`);
    assert.equal(row.percentChange, percentChange, `percentChange for trade price ${price}`);
  }
});

test('without prevClose the previous behaviour is preserved (change vs previous cached price)', () => {
  cache.applyMarketSnapshot([
    { symbol: 'NOPC', name: 'NOPC', price: 50, change: 0, percentChange: 0, volume: 100 },
  ], []);

  cache.ingestLiveTick('NOPC', 51, 1);
  let row = cache.marketCache.tickers.find(t => t.symbol === 'NOPC');
  assert.equal(row.change, 1);
  assert.equal(row.percentChange, 2);

  cache.ingestLiveTick('NOPC', 52, 1);
  row = cache.marketCache.tickers.find(t => t.symbol === 'NOPC');
  assert.equal(row.change, 1, 'measured against the previous cached price');
  assert.equal(row.percentChange, +(1 / 51 * 100).toFixed(2));
});

test('applyQuoteBatch carries previousClose to prevClose and retains it when a later batch omits it', () => {
  cache.applyQuoteBatch([
    { symbol: 'BATCH1', name: 'BATCH1', price: 10, previousClose: 10, change: 0, percentChange: 0, volume: 5 },
  ]);
  let row = cache.marketCache.tickers.find(t => t.symbol === 'BATCH1');
  assert.equal(row.prevClose, 10);
  assert.equal('previousClose' in row, false);

  cache.applyQuoteBatch([
    { symbol: 'BATCH1', name: 'BATCH1', price: 11, change: 1, percentChange: 10, volume: 6 },
  ]);
  row = cache.marketCache.tickers.find(t => t.symbol === 'BATCH1');
  assert.equal(row.prevClose, 10, 'existing prevClose survives an update that omits it');

  cache.ingestLiveTick('BATCH1', 10.5, 1);
  row = cache.marketCache.tickers.find(t => t.symbol === 'BATCH1');
  assert.equal(row.change, 0.5);
  assert.equal(row.percentChange, 5);
});

test('polygon snapshot quotes carry prevDay.c as previousClose', async () => {
  polygon.resetQuoteState();
  const httpGet = async () => ({
    data: {
      tickers: [{
        ticker: 'TSLA',
        lastTrade: { p: 101 },
        prevDay: { c: 100 },
        todaysChange: 1,
        todaysChangePerc: 1,
        day: { v: 500 },
      }],
    },
  });
  const quotes = await polygon.polyQuotes(['TSLA'], { httpGet });
  const q = quotes.get('TSLA');
  assert.equal(q.previousClose, 100);
  assert.equal(q.price, 101);
  assert.equal(q.change, 1);
});

test('fmp quotes carry previousClose', async () => {
  fmp.resetMarketState();
  const httpGet = async () => ({
    data: [{ symbol: 'TSLA', price: 101, previousClose: 100, change: 1, changePercentage: 1, volume: 1000 }],
  });
  const quotes = await fmp.fmpQuotes(['TSLA'], { httpGet });
  assert.equal(quotes.get('TSLA').previousClose, 100);
});

test('mock telemetry carries the demo provider previous close into the cache', () => {
  const mock = mockTelemetry.generateMockTelemetry();
  const tsla = mock.tickers.find(t => t.symbol === 'TSLA');
  assert.ok(Number.isFinite(tsla.previousClose) && tsla.previousClose > 0, 'demo tick exposes its previous close');

  cache.applyMarketSnapshot(mock.tickers, mock.vehicles);
  const row = cache.marketCache.tickers.find(t => t.symbol === 'TSLA');
  assert.ok(Number.isFinite(row.prevClose) && row.prevClose > 0);
  assert.equal('previousClose' in cache.getCachedMarketData().tickers.find(t => t.symbol === 'TSLA'), false);
});
