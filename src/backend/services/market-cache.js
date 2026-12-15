'use strict';

/**
 * In-memory market cache shared by the HTTP routes and the WebSocket feed.
 *
 * Shape:
 *   { updatedAt, tickers: [{ symbol, name, price, change, percentChange, volume }],
 *     vehicles: [{ vehicleId, model, socPct, rangeKm, batteryTempC, motorTempC,
 *                  chargingKw, odometerKm, status }],
 *     meta: { mode, attempts, failures, lastError } }
 *
 * The cache owns mutation and listener notification. The poller
 * (market-poller) and the live Polygon stream feed it; feed-manager
 * subscribes via onCacheUpdate.
 */
const { USE_MOCK_DATA } = require('../config');

const marketCache = {
  updatedAt: null,
  tickers: [],
  vehicles: [],
  meta: { mode: USE_MOCK_DATA === true ? 'mock' : 'external', attempts: 0, failures: 0, lastError: null },
};

const cacheUpdateListeners = [];
let liveFlushPending = false;

/** Symbols whose tick fields changed since the last flush. Cache writes mark
 *  them; notifyCacheUpdate hands the set to listeners and clears it. */
const dirtySymbols = new Set();
const TICK_FIELDS = ['price', 'change', 'percentChange', 'volume'];

function tickFieldsChanged(before, after) {
  return TICK_FIELDS.some(k => before[k] !== after[k]);
}

/** Subscribe to every cache refresh (used by the WebSocket feed manager). */
function onCacheUpdate(cb) {
  cacheUpdateListeners.push(cb);
}

function notifyCacheUpdate() {
  const snapshot = getCachedMarketData();
  const dirty = new Set(dirtySymbols);
  dirtySymbols.clear();
  for (const cb of cacheUpdateListeners) {
    try { cb(snapshot, dirty); } catch (e) { /* listener errors must not break the poller */ }
  }
}

function recordAttempt() {
  marketCache.meta.attempts++;
}

function recordFailure(message) {
  marketCache.meta.failures++;
  if (message) marketCache.meta.lastError = message;
}

/** Graceful degradation: the previous cache is retained as-is. */
function markStaleRetained() {
  marketCache.meta.lastError = 'retained previous cache after failed refresh';
}

/** Normalizes a quote/ticker entry for storage: provider quotes carry
 *  `previousClose`, the cache row keeps it internally as `prevClose`. */
function normalizeTickerEntry(entry) {
  const { previousClose, ...row } = entry;
  if (Number.isFinite(previousClose) && previousClose > 0) row.prevClose = previousClose;
  return row;
}

/** Replaces the cached board wholesale after a successful poll. */
function applyMarketSnapshot(tickers, vehicles) {
  const before = new Map(marketCache.tickers.map(t => [t.symbol, t]));
  const next = tickers.map(normalizeTickerEntry);
  for (const row of next) {
    const prev = before.get(row.symbol);
    if (!prev || tickFieldsChanged(prev, row)) dirtySymbols.add(row.symbol);
  }
  marketCache.updatedAt = new Date().toISOString();
  marketCache.tickers = next;
  marketCache.vehicles = vehicles;
  marketCache.meta.lastError = null;
  notifyCacheUpdate();
}

/** Merges a partial batch of provider-backed quotes into the board (paced
 *  free-tier population): rows not in the batch keep their last known state,
 *  new symbols are appended. No value is manufactured for missing symbols. */
function applyQuoteBatch(entries) {
  if (!Array.isArray(entries) || !entries.length) return;
  const bySym = new Map(marketCache.tickers.map(t => [t.symbol, t]));
  for (const raw of entries) {
    const e = normalizeTickerEntry(raw);
    const existing = bySym.get(e.symbol);
    if (existing) {
      const prev = { price: existing.price, change: existing.change, percentChange: existing.percentChange, volume: existing.volume };
      Object.assign(existing, e);
      if (tickFieldsChanged(prev, existing)) dirtySymbols.add(e.symbol);
    } else {
      const row = { ...e };
      marketCache.tickers.push(row);
      bySym.set(e.symbol, row);
      dirtySymbols.add(e.symbol);
    }
  }
  marketCache.updatedAt = new Date().toISOString();
  marketCache.meta.lastError = null;
  notifyCacheUpdate();
}

/** Live-tick ingestion: applies a trade tick to the cached ticker and
 *  notifies listeners (throttled to one flush per 250 ms during bursts).
 *  Change is measured against the cached day reference (prevClose) when the
 *  provider supplies one, otherwise against the previous cached price — the
 *  provider quote shape carries no prevClose, so the old code produced NaN. */
function ingestLiveTick(symbol, price, size) {
  const t = marketCache.tickers.find(x => x.symbol === symbol);
  if (!t) return;
  const hasPrevClose = Number.isFinite(t.prevClose) && t.prevClose > 0;
  const prev = hasPrevClose ? t.prevClose : t.price;
  const prevTick = { price: t.price, change: t.change, percentChange: t.percentChange, volume: t.volume };
  t.price = price;
  if (hasPrevClose) {
    t.change = +(price - prev).toFixed(2);
    t.percentChange = +((price - prev) / prev * 100).toFixed(2);
  } else {
    t.change = Number.isFinite(prev) ? +(price - prev).toFixed(2) : 0;
    t.percentChange = prev ? +((price - prev) / prev * 100).toFixed(2) : 0;
  }
  t.volume = size ? (t.volume || 0) + size : t.volume;
  if (tickFieldsChanged(prevTick, t)) dirtySymbols.add(symbol);
  marketCache.updatedAt = new Date().toISOString();
  if (!liveFlushPending) {
    liveFlushPending = true;
    setTimeout(() => {
      liveFlushPending = false;
      notifyCacheUpdate();
    }, 250);
  }
}

/** Read-only snapshot of the cached market telemetry (null before first poll). */
function getCachedMarketData() {
  if (!marketCache.updatedAt) return null;
  return {
    updatedAt: marketCache.updatedAt,
    // prevClose is an internal day reference — never exposed in /api/market.
    tickers: marketCache.tickers.map(t => {
      const { prevClose, ...row } = t;
      return row;
    }),
    vehicles: marketCache.vehicles.map(v => ({ ...v })),
    meta: { ...marketCache.meta },
  };
}

module.exports = {
  marketCache,
  onCacheUpdate,
  notifyCacheUpdate,
  recordAttempt,
  recordFailure,
  markStaleRetained,
  applyMarketSnapshot,
  applyQuoteBatch,
  ingestLiveTick,
  getCachedMarketData,
};
