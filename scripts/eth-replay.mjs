import { Decimal } from 'decimal.js';
import { computeFundingBreakdown } from '../apps/backend/dist/phase1/replay.js';
import { BINANCE, decide, hasSize, PairMarket, pricePair } from './eth-pair.mjs';

const HOUR = 3600000;
const sum = values => Decimal.sum(0, ...values).toString();
const add = (counts, key) => { counts[key] = (counts[key] ?? 0) + 1; };

export function accountTrade(entry, exit, extraBps, settlements, endTs) {
  const at = exit?.at ?? endTs;
  const longBn = entry.buy.symbol === BINANCE;
  const direction = longBn ? 'LONG_BN_SHORT_HL' : 'LONG_HL_SHORT_BN';
  const qty = new Decimal(entry.qty);
  const funding = computeFundingBreakdown({
    liveSettledFunding: settlements, direction, qtyEth: entry.qty, entryTs: entry.at, exitTs: at,
    fallbackBnPriceUsdt: null, fallbackHlPriceUsdc: null,
    fallbackFxRate: (longBn ? exit?.buy : exit?.sell)?.fx ?? '1', fallbackFxSource: 'parity_fallback',
  });
  const missing = [];
  for (let hour = Math.floor(entry.at / HOUR) + 1; hour * HOUR <= at; hour++) {
    for (const venue of hour % 8 ? ['HYPERLIQUID'] : ['BINANCE', 'HYPERLIQUID']) {
      if (!settlements.some(s => !s.isHistoricalBackfill && s.venue === venue
        && Math.abs(s.settlementTime - hour * HOUR) < 60000)) missing.push([venue, hour * HOUR]);
    }
  }
  const known = !missing.length && funding.legs.every(leg => leg.cashflowUsdt !== null
    && leg.fxSource !== 'parity_fallback');
  const fills = [entry.buy, entry.sell, ...(exit ? [exit.buy, exit.sell] : [])];
  const turnover = Decimal.sum(...fills.map(leg => qty.mul(leg.usdt)));
  const fees = turnover.mul('0.0005');
  const friction = turnover.mul(extraBps).div(10000);
  // Settle each native contract separately, then convert its PnL using close-time FX.
  const gross = exit ? new Decimal(exit.sell.price).minus(entry.buy.price).mul(exit.sell.fx)
    .plus(new Decimal(entry.sell.price).minus(exit.buy.price).mul(exit.buy.fx)).mul(qty) : null;
  const net = gross && known ? gross.plus(funding.netUsd).minus(fees).minus(friction) : null;
  return { direction, fees: fees.toString(), friction: friction.toString(), borrowing: '0',
    gross: gross?.toString() ?? null, funding, missing, fundingKnown: known, net: net?.toString() ?? null };
}

function finishScenario(s, snapshot, settlements, end) {
  const mark = s.entry && pricePair(snapshot, 1 - s.entry.buyIndex, s.extraBps, true, true);
  const rows = s.trades.map(({ entry, exit }) => ({
    id: s.id, entry, exit, open: false, ...accountTrade(entry, exit, s.extraBps, settlements, end),
  }));
  const closed = rows.length;
  const hourly = {};
  for (const row of rows) {
    const hour = new Date(row.exit.at).toISOString().slice(0, 13) + ':00Z';
    hourly[hour] = row.net === null || hourly[hour] === null ? null : sum([hourly[hour] ?? '0', row.net]);
  }
  const known = rows.every(row => row.fundingKnown);
  const realized = known ? sum(rows.map(row => row.net)) : null;
  const best = known && closed ? Decimal.max(...rows.map(row => row.net)) : null;
  const bestHour = best && Decimal.max(...Object.values(hourly));
  const open = s.entry ? {
    id: s.id, entry: s.entry, open: true, mark: mark.reason ? null : mark, reason: mark.reason ?? null,
    ...accountTrade(s.entry, mark.reason ? null : mark, s.extraBps, settlements, end - 1),
  } : null;
  if (open) rows.push(open);
  const full = realized === null || (open && open.net === null) ? null : sum([realized, open?.net ?? '0']);
  const exBest = best && new Decimal(realized).minus(best).toString();
  const exHour = bestHour && new Decimal(realized).minus(bestHour).toString();
  const evidenceGap = full === null || Boolean(s.pending);
  const passed = !evidenceGap && closed > 0 && new Decimal(full).gt(0)
    && new Decimal(exBest).gt(0) && new Decimal(exHour).gt(0);
  const summary = { id: s.id, ageMs: s.age, delayMs: s.delay, extraBps: s.extraBps,
    coverageMs: s.coverageMs, decisions: s.decisions, rejects: s.rejects, arrivalsRejected: s.failed,
    closed, realized, hourly, best: best?.toString() ?? null, exBest, bestHour: bestHour?.toString() ?? null,
    exHour, open: Boolean(open), mark: open?.net ?? null, unvaluedReason: open?.reason ?? null,
    pending: s.pending, full, fees: sum(rows.map(r => r.fees)), friction: sum(rows.map(r => r.friction)),
    funding: rows.every(r => r.fundingKnown) ? sum(rows.map(r => r.funding.netUsd)) : null,
    verdict: evidenceGap ? 'INCOMPLETE' : passed ? 'PASS' : 'FAIL' };
  return { summary, rows };
}

export class EthReplay {
  market = new PairMarket();
  settlements = new Map();
  groups = [];
  lastSeq = -1;

  constructor(start, end) {
    this.start = start;
    this.end = end;
    this.previous = start;
    for (const age of [5000, 10000, 15000]) {
      const scenarios = [];
      for (const extraBps of [0, 1]) {
        for (const delay of [100, 250, 500]) {
          scenarios.push({ id: [age, delay, extraBps].join('-'), age, delay, extraBps, coverageMs: 0,
            decisions: 0, rejects: {}, failed: {}, pending: null, entry: null, trades: [] });
        }
      }
      this.groups.push({ age, scenarios, validUntil: start });
    }
  }

  advance(ts) {
    for (const group of this.groups) {
      const duration = Math.max(0, Math.min(ts, group.validUntil) - this.previous);
      for (const s of group.scenarios) {
        s.coverageMs += duration;
        const order = s.pending;
        if (!order || order.arrival > ts || order.arrival >= this.end) continue;
        s.pending = null;
        const snapshot = this.market.snapshot(order.arrival, group.age);
        const fill = pricePair(snapshot, order.signal.buyIndex, s.extraBps, Boolean(s.entry));
        if (fill.reason || fill.generation !== order.signal.generation) {
          add(s.failed, fill.reason ?? 'generation_changed');
          continue;
        }
        fill.signal = order.signal;
        if (s.entry) {
          s.trades.push({ entry: s.entry, exit: fill });
          s.entry = null;
        } else s.entry = fill;
      }
    }
    this.previous = ts;
  }

  apply(event) {
    const ts = event.recvTs;
    if (ts < this.start || ts >= this.end) throw new Error('Out-of-window event');
    if (ts < this.previous || (ts === this.previous && event.recvSeq <= this.lastSeq)) {
      throw new Error('Non-causal receipt sequence');
    }
    this.lastSeq = event.recvSeq;
    if (event.type === 'funding_settled') {
      if (!event.isHistoricalBackfill) this.settlements.set(event.venue + event.settlementTime, event);
      return;
    }
    // Timed arrivals lack a receive sequence, so settle before this millisecond's first frame.
    this.advance(ts);
    if (!this.market.apply(event)) return;
    const cache = new Map();
    for (const group of this.groups) {
      const snapshot = this.market.snapshot(ts, group.age);
      const usable = hasSize(snapshot, 0) || hasSize(snapshot, 1);
      group.validUntil = usable ? snapshot.until : ts;
      for (const s of group.scenarios) {
        if (s.pending) continue;
        const key = s.entry ? 2 + s.entry.buyIndex : s.extraBps;
        // Age changes validity only. Valid groups observe the same prices at this tick.
        let signal = snapshot.reason ? snapshot : cache.get(key);
        if (!signal) {
          signal = decide(snapshot, s.extraBps, s.entry);
          cache.set(key, signal);
        }
        if (signal.reason) add(s.rejects, (s.entry ? 'exit_' : 'entry_') + signal.reason);
        else {
          s.decisions++;
          s.pending = { signal: { ...signal, seq: event.recvSeq }, arrival: ts + s.delay };
        }
      }
    }
  }

  finish() {
    this.advance(this.end);
    const settlements = [...this.settlements.values()];
    return this.groups.flatMap(group => group.scenarios.map(s =>
      finishScenario(s, this.market.snapshot(this.end - 1, group.age), settlements, this.end)));
  }
}
