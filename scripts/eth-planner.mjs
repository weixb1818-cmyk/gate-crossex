import { Decimal } from 'decimal.js';
import { buildCrossExShadowOrderIntent } from '../apps/backend/dist/phase2/shadow-gateway.js';
import { SharedMarginCoordinator } from '../apps/backend/dist/phase2/shared-margin-coordinator.js';
import { BINANCE, HYPERLIQUID, PairMarket, decide, pricePair } from './eth-pair.mjs';

export function intent(config, leg, quantity, id, at, reduceOnly) {
  const rule = config.symbols.find(r => r.symbol === leg.symbol);
  if (!rule || rule.state !== 'live' || rule.business_type !== 'FUTURE'
    || ![BINANCE, HYPERLIQUID].includes(leg.symbol)) throw new Error('contract_unavailable');
  const qty = new Decimal(quantity);
  if (!qty.isFinite() || !qty.gt(0) || !qty.mod(rule.lot_size).eq(0)) throw new Error('quantity_step');
  if (qty.lt(rule.min_size) || (rule.max_limit_size && qty.gt(rule.max_limit_size))) throw new Error('size');
  if (!new Decimal(leg.limit).mod(rule.tick_size).eq(0)) throw new Error('price_tick');
  if (rule.min_notional && qty.mul(leg.limit).lt(rule.min_notional)) throw new Error('min_notional');
  return buildCrossExShadowOrderIntent({
    intentId: id, symbol: leg.symbol, side: leg.side, semantics: 'PROTECTIVE_LIMIT_IOC',
    qtyEth: qty.toString(), referencePrice: leg.limit, protectiveSlippageBps: '0', reduceOnly,
    catalog: { crossexRules: [{ symbol: rule.symbol, state: rule.state, minSize: rule.min_size,
      minNotional: rule.min_notional, lotSize: rule.lot_size, tickSize: rule.tick_size }] }, decisionTs: at,
  }).request;
}

export class Planner {
  market = new PairMarket();
  ts = -1;
  seq = -1;
  constructor(config) {
    if (![5000, 10000, 15000].includes(config.ageMs) || ![100, 250, 500].includes(config.delayMs)
      || ![0, 1].includes(config.extraBps) || !new Decimal(config.availableMargin).isFinite()
      || new Decimal(config.availableMargin).lt(0)) throw new Error('invalid_config');
    this.config = structuredClone(config);
  }

  checkReceipt(e) {
    if (!Number.isSafeInteger(e.recvTs) || !Number.isSafeInteger(e.recvSeq)
      || e.recvTs < this.ts || (e.recvTs === this.ts && e.recvSeq <= this.seq)) {
      throw new Error('receipt_order');
    }
  }

  accept(e) {
    this.checkReceipt(e);
    this.ts = e.recvTs;
    this.seq = e.recvSeq;
    return this.market.apply(e);
  }

  plan(position = null) {
    const snapshot = this.market.snapshot(this.ts, this.config.ageMs);
    const signal = decide(snapshot, this.config.extraBps, position);
    if (signal.reason) return signal;
    const qty = position?.qty ?? signal.qty;
    const id = 'eth-' + signal.at + '-' + this.seq;
    let requests;
    try {
      requests = [signal.buy, signal.sell].map((leg, i) =>
        intent(this.config, leg, qty, id + '-' + i, this.ts, Boolean(position)));
    } catch (error) {
      return { reason: error.message };
    }
    let reservation = null;
    if (!position) {
      const amounts = [signal.buy, signal.sell].map(leg => new Decimal(leg.limit).mul(leg.fx).mul(qty));
      const result = new SharedMarginCoordinator().tryReserve({ strategyId: 'eth', reservationId: id,
        mode: 'SHADOW', perLegNotionalUsd: Decimal.max(...amounts).toString(), leverage: '5',
        atMs: this.ts, accountAvailableMarginUsd: this.config.availableMargin });
      if (!result.ok) return { reason: result.reason };
      reservation = result.reservation;
    }
    return { signal, qty, id, requests, reservation, exit: Boolean(position), arrival: this.ts + this.config.delayMs };
  }

  arrival(order) {
    const snapshot = this.market.snapshot(order.arrival, this.config.ageMs);
    const fill = pricePair(snapshot, order.signal.buyIndex, this.config.extraBps, order.exit);
    if (fill.reason) return fill;
    if (fill.generation !== order.signal.generation) return { reason: 'generation_changed' };
    if (new Decimal(fill.buy.limit).gt(order.requests[0].price)
      || new Decimal(fill.sell.limit).lt(order.requests[1].price)) return { reason: 'limit' };
    return { ...fill, qty: order.qty };
  }
}
