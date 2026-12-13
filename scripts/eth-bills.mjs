import { Decimal } from 'decimal.js';
import { BINANCE, HYPERLIQUID } from './eth-pair.mjs';
import { computeFundingBreakdown } from '../apps/backend/dist/phase1/replay.js';

const HOUR = 3600000;

// Match the venue's own fills FIFO, including repairs. Rebuild from immutable reports on every audit.
export function bills(state, end) {
  let net = new Decimal(0);
  const legs = [];
  const missing = [];
  for (const symbol of [BINANCE, HYPERLIQUID]) {
    const venue = symbol.split('_')[0];
    const lots = [];
    let fees = new Decimal(0);
    let friction = new Decimal(0);
    let gross = new Decimal(0);
    let funding = new Decimal(0);
    const settlements = [];
    function settle(lot, qty, until) {
      const records = state.settlements.filter(e => e.venue === venue && !e.isHistoricalBackfill);
      const longBn = (lot.side === 'BUY') === (symbol === BINANCE);
      const result = computeFundingBreakdown({
        liveSettledFunding: records, direction: longBn ? 'LONG_BN_SHORT_HL' : 'LONG_HL_SHORT_BN',
        qtyEth: qty.toString(), entryTs: lot.at, exitTs: until, fallbackBnPriceUsdt: null,
        fallbackHlPriceUsdc: null, fallbackFxRate: '1', fallbackFxSource: 'parity_fallback',
      });
      for (let h = Math.floor(lot.at / HOUR) + 1; h * HOUR <= until; h++) {
        if (symbol === BINANCE && h % 8) continue;
        if (!records.some(r => Math.abs(r.settlementTime - h * HOUR) < 60000)) missing.push([venue, h * HOUR]);
      }
      for (const leg of result.legs) {
        if (leg.cashflowUsdt === null || leg.fxSource === 'parity_fallback') missing.push([venue, leg.settlementTime]);
        settlements.push(leg);
      }
      funding = funding.plus(result.netUsd);
    }
    for (const f of state.fills.filter(f => f.symbol === symbol)) {
      let qty = new Decimal(f.qty);
      fees = fees.plus(new Decimal(f.fee).mul(f.fx));
      friction = friction.plus(qty.mul(f.price).mul(f.fx).mul(state.config.extraBps).div(10000));
      while (qty.gt(0) && lots.length && lots[0].side !== f.side) {
        const lot = lots[0];
        const matched = Decimal.min(qty, lot.qty);
        gross = gross.plus(new Decimal(f.price).minus(lot.price).mul(lot.side === 'BUY' ? 1 : -1)
          .mul(f.fx).mul(matched));
        settle(lot, matched, f.at);
        lot.qty = lot.qty.minus(matched);
        if (lot.qty.eq(0)) lots.shift();
        qty = qty.minus(matched);
      }
      if (qty.gt(0)) lots.push({ side: f.side, qty, price: f.price, at: f.at });
    }
    for (const lot of lots) settle(lot, lot.qty, end);
    const signedQty = lots.reduce((q, l) => q.plus(l.qty.mul(l.side === 'BUY' ? 1 : -1)), new Decimal(0));
    legs.push({ symbol, signedQty: signedQty.toString(), gross: gross.toString(), funding: funding.toString(),
      fees: fees.toString(), friction: friction.toString(), settlements });
    net = net.plus(gross).plus(funding).minus(fees).minus(friction);
  }
  return { legs, missing, accountNet: null, simulatedNet: missing.length || state.pending || state.lock
    || legs.some(l => l.signedQty !== '0') ? null : net.toString() };
}
