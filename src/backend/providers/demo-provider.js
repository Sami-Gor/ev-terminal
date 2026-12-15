'use strict';

/**
 * Deterministic simulated market-data provider.
 * Powers the terminal end-to-end when no API keys are configured and acts as
 * the offline fallback for quote/financial lookups.
 */
const { PROVIDER_MODE } = require('../config');
const { NewsEvent } = require('../model/NewsModel');
const { enrichHeadline } = require('../services/NewsCorrelationEngine');
const { hashSeed, mulberry32 } = require('../services/seeded-random');

const DEFAULT_UNIVERSE = [
  { sym: 'TSLA', name: 'Tesla Inc', sector: 'PURE', base: 245 },
  { sym: 'RIVN', name: 'Rivian Automotive', sector: 'PURE', base: 14.5 },
  { sym: 'LCID', name: 'Lucid Group', sector: 'PURE', base: 2.4 },
  { sym: 'NIO', name: 'NIO Inc ADR', sector: 'PURE', base: 5.1 },
  { sym: 'XPEV', name: 'XPeng Inc ADR', sector: 'PURE', base: 21 },
  { sym: 'LI', name: 'Li Auto Inc ADR', sector: 'PURE', base: 29 },
  { sym: 'PSNY', name: 'Polestar Automotive', sector: 'PURE', base: 1.2 },
  { sym: 'BYDDY', name: 'BYD Co ADR (1211.HK)', sector: 'PURE', base: 58 },
  { sym: '300750.SZ', name: 'CATL Energy (Contemporary Amperex)', sector: 'BATT', base: 262 },
  { sym: '3931.HK', name: 'CALB Group (China Amperex)', sector: 'BATT', base: 41 },
  { sym: 'PCRFY', name: 'Panasonic Energy ADR', sector: 'BATT', base: 11.2 },
  { sym: '373220.KS', name: 'LG Energy Solution', sector: 'BATT', base: 214 },
  { sym: 'ALB', name: 'Albemarle (lithium)', sector: 'BATT', base: 86 },
];

const demoCache = new Map(); // sym → { bars, prevClose, price, volume }

function lastWeekdays(count) {
  const out = [];
  const d = new Date();
  while (out.length < count) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) out.push(d.toISOString().slice(0, 10));
    d.setDate(d.getDate() - 1);
  }
  return out.reverse();
}

function demoSeries(sym) {
  if (demoCache.has(sym)) return demoCache.get(sym);
  const r = mulberry32(hashSeed(sym + '|demo'));
  const seeded = DEFAULT_UNIVERSE.find(u => u.sym === sym);
  // Registry is EV/battery-only: universe symbols anchor to realistic bases,
  // anything else (e.g. user-added custom trackers) gets a generic random walk.
  let px = seeded && seeded.base ? seeded.base : Math.exp(r() * 4.6 + 0.9);
  const dates = lastWeekdays(60);
  const bars = [];
  for (let i = 0; i < 60; i++) {
    px = Math.max(0.2, px * (1 + (r() - 0.48) * 0.02));
    const o = px * (1 + (r() - 0.5) * 0.01);
    const h = Math.max(o, px) * (1 + r() * 0.012);
    const l = Math.min(o, px) * (1 - r() * 0.012);
    const v = Math.round(3e6 + r() * 9e7);
    bars.push({ date: dates[i], o: +o.toFixed(2), h: +h.toFixed(2), l: +l.toFixed(2), c: +px.toFixed(2), v });
  }
  const state = { bars, prevClose: bars[58].c, price: bars[59].c, volume: bars[59].v };
  demoCache.set(sym, state);
  return state;
}

function demoHistory(sym) {
  return { bars: demoSeries(sym).bars, provider: 'demo' };
}

function demoQuote(sym) {
  const s = demoSeries(sym);
  const change = +(s.price - s.prevClose).toFixed(2);
  return {
    symbol: sym,
    name: `${sym} (simulated)`,
    price: s.price,
    change,
    percentChange: +(change / s.prevClose * 100).toFixed(2),
    volume: s.volume,
    sectorHint: '',
    provider: 'demo',
    profile: { note: 'synthetic demo feed — no API keys configured' },
  };
}

function demoTick(sym) {
  const s = demoSeries(sym);
  s.price = Math.max(0.05, s.price * (1 + (Math.random() - 0.485) * 0.004));
  s.volume += Math.round(Math.random() * 250000);
  const change = +(s.price - s.prevClose).toFixed(2);
  return {
    price: +s.price.toFixed(2),
    previousClose: s.prevClose,
    change,
    percentChange: +(change / s.prevClose * 100).toFixed(2),
    volume: s.volume,
  };
}

/** Simulated 4H/15M intraday bars anchored to the symbol's current sim price. */
function intradayBars(sym, timeframe) {
  const price = demoSeries(sym).price;
  const r = mulberry32(hashSeed(sym + '|' + timeframe));
  const cfg = timeframe === '4h'
    ? { count: 60, stepMin: 240, vol: 0.01, starts: [570, 810] }
    : { count: 60, stepMin: 15, vol: 0.0035, starts: Array.from({ length: 26 }, (_, i) => 570 + i * 15) };
  const times = [];
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  while (times.length < cfg.count) {
    const dow = day.getDay();
    if (dow !== 0 && dow !== 6) {
      for (const minute of cfg.starts) {
        const d = new Date(day.getTime() + minute * 60000);
        if (d.getTime() <= Date.now()) times.push(d.getTime());
      }
    }
    day.setDate(day.getDate() - 1);
  }
  times.sort((a, b) => a - b);
  const stamps = times.slice(-cfg.count);
  const closes = new Array(stamps.length);
  closes[stamps.length - 1] = price;
  for (let i = stamps.length - 2; i >= 0; i--) {
    closes[i] = closes[i + 1] / (1 + (r() - 0.485) * 2 * cfg.vol);
  }
  const bars = stamps.map((t, i) => {
    const c = closes[i];
    const o = i > 0 ? closes[i - 1] : c * (1 - (r() - 0.5) * cfg.vol);
    const h = Math.max(o, c) * (1 + r() * cfg.vol * 0.6);
    const l = Math.min(o, c) * (1 - r() * cfg.vol * 0.6);
    const v = Math.round((timeframe === '4h' ? 2e5 : 5e4) + r() * (timeframe === '4h' ? 8e6 : 2e6));
    return { date: new Date(t).toISOString(), o: +o.toFixed(2), h: +h.toFixed(2), l: +l.toFixed(2), c: +c.toFixed(2), v };
  });
  return { symbol: sym, timeframe, provider: PROVIDER_MODE === 'demo' ? 'demo' : PROVIDER_MODE + '-sim', bars };
}

function simDeliveries(sym, sector) {
  const r = mulberry32(hashSeed(sym + '|dlv'));
  const unit = sector === 'PURE' ? 'vehicles' : 'GWh';
  const quarterly = sector === 'PURE' ? 4e4 + r() * 4.6e5 : 8 + r() * 110;
  const yoY = (r() - 0.25) * 0.9 * 100;
  return { unit, quarterly, annual: quarterly * 4, yoY };
}

function demoFinancials(sym) {
  const r = mulberry32(hashSeed(sym + '|fin'));
  const price = demoSeries(sym).price;
  const shares = 0.3e9 + r() * 3.5e9;
  const marketCap = price * shares;
  const revenueTTM = marketCap / (2 + r() * 9);
  const grossMargin = 0.09 + r() * 0.28;
  const netMargin = -0.08 + r() * 0.3;
  const netIncomeTTM = revenueTTM * netMargin;
  const rdSpendTTM = revenueTTM * (0.02 + r() * 0.07);
  const cashSTI = revenueTTM * (0.25 + r() * 0.7);
  const debt = revenueTTM * (0.1 + r() * 0.9);
  const ev = marketCap + debt - cashSTI;
  const sector = (DEFAULT_UNIVERSE.find(u => u.sym === sym) || {}).sector || 'PURE';
  const quarters = ['Q1', 'Q2', 'Q3', 'Q4'].map(q => ({
    label: q,
    revenue: revenueTTM / 4 * (0.85 + r() * 0.3),
    netIncome: netIncomeTTM / 4 * (0.7 + r() * 0.6),
    rd: rdSpendTTM / 4 * (0.9 + r() * 0.2),
  }));
  // Modeled quarterly balance sheet — internally consistent (assets =
  // liabilities + equity) and explicitly part of the modeled payload.
  const balanceHistory = quarters.map(q => {
    const cashAndEquivalents = cashSTI * (0.7 + r() * 0.4);
    const shortTermInvestments = cashSTI * (0.1 + r() * 0.3);
    const inventory = revenueTTM / 4 * (0.1 + r() * 0.15);
    const currentAssets = cashAndEquivalents + shortTermInvestments + inventory + revenueTTM / 4 * (0.05 + r() * 0.1);
    const totalAssets = currentAssets + revenueTTM * (0.4 + r() * 0.6);
    const currentLiabilities = currentAssets * (0.35 + r() * 0.3);
    const totalLiabilities = Math.min(totalAssets * 0.85, currentLiabilities + debt * (0.9 + r() * 0.4));
    return {
      label: q.label,
      date: null,
      fiscalYear: null,
      period: q.label,
      cashAndEquivalents: +(cashAndEquivalents.toFixed(2)),
      shortTermInvestments: +(shortTermInvestments.toFixed(2)),
      cashAndShortTermInvestments: +((cashAndEquivalents + shortTermInvestments).toFixed(2)),
      inventory: +(inventory.toFixed(2)),
      currentAssets: +(currentAssets.toFixed(2)),
      totalAssets: +(totalAssets.toFixed(2)),
      currentLiabilities: +(currentLiabilities.toFixed(2)),
      totalLiabilities: +(totalLiabilities.toFixed(2)),
      stockholdersEquity: +((totalAssets - totalLiabilities).toFixed(2)),
      totalDebt: +(debt.toFixed(2)),
      netDebt: +((debt - cashAndEquivalents - shortTermInvestments).toFixed(2)),
    };
  });
  // Modeled quarterly cash flow with provider/accounting signs preserved
  // (capital expenditure stays negative).
  const cashFlowHistory = quarters.map(q => {
    const operatingCashFlow = netIncomeTTM / 4 * (1.1 + r() * 0.8);
    const capitalExpenditure = -(revenueTTM / 4) * (0.05 + r() * 0.08);
    const investingCashFlow = capitalExpenditure - revenueTTM / 4 * r() * 0.05;
    const financingCashFlow = netIncomeTTM / 4 * (-0.1 + r() * 0.5);
    return {
      label: q.label,
      date: null,
      fiscalYear: null,
      period: q.label,
      operatingCashFlow: +(operatingCashFlow.toFixed(2)),
      capitalExpenditure: +(capitalExpenditure.toFixed(2)),
      freeCashFlow: +((operatingCashFlow + capitalExpenditure).toFixed(2)),
      investingCashFlow: +(investingCashFlow.toFixed(2)),
      financingCashFlow: +(financingCashFlow.toFixed(2)),
      netChangeInCash: +((operatingCashFlow + investingCashFlow + financingCashFlow).toFixed(2)),
      cashAtEndOfPeriod: +(cashSTI * (0.6 + r() * 0.5)).toFixed(2),
    };
  });
  // Modeled annual income history (deterministic; no extra requests). Values
  // are magnitudes of the modeled quarterly run-rate, not reported figures —
  // provenance stays explicit via `financialsMode: 'modeled'`.
  const annual = [2025, 2024].map(year => {
    const revenue = revenueTTM * (0.86 + r() * 0.2);
    const netIncome = netIncomeTTM * (0.9 + r() * 0.3);
    return {
      label: `FY ${year}`,
      date: null,
      fiscalYear: String(year),
      period: 'FY',
      revenue: +revenue.toFixed(2),
      grossProfit: +(revenue * grossMargin).toFixed(2),
      operatingIncome: +netIncome.toFixed(2),
      ebitda: +(netIncome * (1.5 + r() * 0.4)).toFixed(2),
      netIncome: +netIncome.toFixed(2),
      eps: +(netIncome / shares).toFixed(2),
      epsDiluted: +(netIncome / shares).toFixed(2),
      rd: +(rdSpendTTM * (0.9 + r() * 0.2)).toFixed(2),
    };
  });
  return {
    symbol: sym,
    provider: 'demo',
    financialsMode: 'modeled',
    deliveriesMode: 'modeled',
    asOf: new Date().toISOString().slice(0, 10),
    marketCap,
    peTTM: netIncomeTTM > 0 ? marketCap / netIncomeTTM : null,
    evSales: revenueTTM > 0 ? ev / revenueTTM : null,
    fcfTTM: netIncomeTTM * (0.6 + r() * 1.2),
    grossMargin,
    netMargin,
    revenueTTM,
    netIncomeTTM,
    rdSpendTTM,
    cashSTI,
    deliveryUnit: sector === 'PURE' ? 'vehicles' : 'GWh',
    deliveriesSim: simDeliveries(sym, sector),
    deliveriesNote: 'deliveries/shipments are modeled estimates, not reported figures',
    history: quarters,
    balanceHistory,
    cashFlowHistory,
    annual,
  };
}

/* ---------------- mock news wire (enriched by NewsCorrelationEngine) ----- */

const RAW_NEWS = [
  { time: '16:30:01', headline: 'XPeng ADRs slide as demo delivery figures miss estimates — DEMO WIRE', summary: 'Demo tape: XPEV declines on a soft monthly figure; peers hold modest gains.' },
  { time: '16:15:00', headline: 'Lithium slips as slower EV ramp tempers spot demand — DEMO WIRE', summary: 'Demo metals: carbonate offers ease and spodumune weakness returns on the desk.' },
  { time: '16:00:02', headline: 'Closing bell: battery names lead tape as a delivery beat lifts pure-plays — DEMO WIRE', summary: 'Advancers lead decliners into the finish; cell makers top the most-active board on the demo sample.' },
  { time: '15:42:11', headline: 'Momentum EV names extend gains; late-day rotation into pure-play makers — DEMO WIRE', summary: 'XPeng and NIO ADRs firm into the close and outpace the broader demo complex.' },
  { time: '15:05:48', headline: 'Lithium carbonate spot firms on restocking chatter; spodumune quotes follow — DEMO WIRE', summary: 'Battery-grade lithium marked higher for a third session; converters cite steady cathode orders.' },
  { time: '14:02:07', headline: 'Solid-state watch: pilot-line yields improve per supply-chain checks — DEMO WIRE', summary: 'Demo note flags incremental progress at pre-commercial lines; next-gen chemistry names bid.' },
  { time: '12:15:44', headline: 'Midday: EV sector breadth improves; lagging ADR complex turns positive — DEMO WIRE', summary: 'Halfway mark on the demo tape: the pure-play cohort recovers early losses.' },
  { time: '11:52:19', headline: 'Cathode order leads stretch into Q4; LFP cell quotes edge higher — DEMO WIRE', summary: 'Demo supply-chain tracker shows continued LFP momentum across passenger EV programs.' },
  { time: '09:30:01', headline: 'US cash open: EV names little changed after mixed overnight session — DEMO WIRE', summary: 'Demo open: flat start for the EV universe; battery names pre-market leaders.' },
  { time: '08:55:23', headline: 'Asia session review: NEV wholesale estimates revised higher for the month — DEMO WIRE', summary: 'Demo Asia desk: China NEV run-rate lifts sentiment across the ADR complex.' },
  { time: '07:31:05', headline: 'Overnight digest: separator and electrolyte pricing stable per checks — DEMO WIRE', summary: 'Demo supply chain: input costs ex-lithium remain well-behaved.' },
  { time: '07:02:44', headline: 'Week in review: EV tape climbs wall of worry into month-end — DEMO WIRE', summary: 'Demo weekly: EV universe outpaces broad benchmarks on the demo sample.' },
  { time: '06:15:09', headline: 'Asia close: EV platform cohort outperforms; delivery-day catalysts ahead — DEMO WIRE', summary: 'Demo Asia close: platform-economy strength spills into NEV names.' },
];

let newsCache = null;

/** Mock news wire — raw headlines enriched by the topic-correlation engine. */
function demoNews() {
  if (newsCache) return newsCache;
  const today = new Date().toISOString().slice(0, 10);
  newsCache = RAW_NEWS
    .map((raw, i) => {
      const enriched = enrichHeadline(raw);
      return new NewsEvent({
        id: `news-${i + 1}`,
        timestamp: `${today}T${raw.time}Z`,
        headline: raw.headline,
        summary: raw.summary,
        ...enriched,
      }).toJSON();
    })
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  return newsCache;
}

module.exports = {
  DEFAULT_UNIVERSE,
  demoHistory,
  demoQuote,
  demoTick,
  demoFinancials,
  demoNews,
  intradayBars,
  simDeliveries,
};
