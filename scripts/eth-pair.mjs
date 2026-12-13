import { Decimal } from 'decimal.js';
import { walkOrderBookDepth } from '../apps/backend/dist/phase1/orderbook-state.js';
import { CROSSEX_ETH_SYMBOLS } from '../apps/backend/dist/phase2/crossex-depth-gate.js';

export const [BINANCE, HYPERLIQUID] = CROSSEX_ETH_SYMBOLS;
export const ASTER = 'ASTER_FUTURE_ETH_USDT';
export const QTY = '0.500';
const positive = value => typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)
  && Number.isFinite(Number(value)) && Number(value) > 0;

function validSide(levels, ascending) {
  if (!Array.isArray(levels) || !levels.length || levels.length > 20) return false;
  let last = ascending ? 0 : Infinity;
  for (const level of levels) {
    if (!Array.isArray(level) || !positive(level[0]) || !positive(level[1])) return false;
    const price = Number(level[0]);
    if (ascending ? price <= last : price >= last) return false;
    last = price;
  }
  return true;
}

function depth(payload, qty) {
  if (!validSide(payload.a, true) || !validSide(payload.b, false)
    || Number(payload.b[0][0]) >= Number(payload.a[0][0])) return { reason: 'invalid_depth' };
  const buy = walkOrderBookDepth(payload.a, qty);
  const sell = walkOrderBookDepth(payload.b, qty);
  if (!buy.fillable || !sell.fillable) return { reason: 'shallow_depth' };
  return { buy, sell };
}

function ticker(p) {
  if (![p.bp, p.ap, p.bs, p.as].every(positive) || Number(p.bp) >= Number(p.ap)) {
    return { reason: 'invalid_ticker' };
  }
  return { bid: p.bp, ask: p.ap, bidQty: p.bs, askQty: p.as };
}

export class PairMarket {
  generation = 0;
  connected = false;
  books = new Map();
  ticks = new Map();
  fx = null;

  constructor(second = HYPERLIQUID, qty = QTY) {
    if (![HYPERLIQUID, ASTER].includes(second) || !positive(qty)) throw new Error('Invalid ETH pair');
    this.symbols = [BINANCE, second];
    this.qty = qty;
  }

  apply(event) {
    const { type, recvTs, recvSeq, connGen, symbol, payload } = event;
    if (type === 'conn_event' && event.venue === 'CROSSEX') {
      const opening = event.status === 'open';
      if (opening ? connGen <= this.generation : connGen !== this.generation) return false;
      this.generation = connGen;
      this.connected = opening;
      this.books.clear();
      this.ticks.clear();
      return true;
    }
    if (type === 'fx_rate' && this.symbols[1] === HYPERLIQUID) {
      this.fx = event.pair === 'USDC_USDT' && event.source === 'gate_spot_ticker' && positive(event.rate)
        ? { rate: event.rate, recvTs } : null;
      return true;
    }
    if (!this.connected || type !== 'cx_raw' || connGen !== this.generation
      || !this.symbols.includes(symbol)) return false;
    const isTick = event.channel === 'ticker';
    if (!isTick && event.channel !== 'order_book_20') return false;
    const target = isTick ? this.ticks : this.books;
    if (payload?.s !== symbol || !Number.isSafeInteger(payload.ts) || payload.ts <= 0) {
      target.delete(symbol);
      return true;
    }
    const data = isTick ? ticker(payload) : depth(payload, this.qty);
    target.set(symbol, { ...data, recvTs, recvSeq, ts: payload.ts });
    return true;
  }

  snapshot(now, secondAge) {
    if (!this.connected) return { reason: 'disconnected' };
    const needsFx = this.symbols[1] === HYPERLIQUID;
    if (needsFx && (!this.fx || this.fx.recvTs > now || now - this.fx.recvTs > 60000)) {
      return { reason: 'invalid_fx' };
    }
    let until = needsFx ? this.fx.recvTs + 60000 : Infinity;
    const legs = [];
    for (const symbol of this.symbols) {
      const book = this.books.get(symbol);
      const tick = this.ticks.get(symbol);
      if (!book || !tick) return { reason: 'missing_quote' };
      if (book.reason || tick.reason) return { reason: book.reason ?? tick.reason };
      if (book.recvTs > now || tick.recvTs > now || book.ts > book.recvTs + 2000 || tick.ts > now) {
        return { reason: 'future_quote' };
      }
      const age = symbol === BINANCE ? 15000 : secondAge;
      const depthEnd = Math.min(book.recvTs, book.ts) + age;
      const tickEnd = Math.min(tick.recvTs, tick.ts) + 2000;
      if (now > depthEnd) return { reason: 'stale_depth' };
      if (now > tickEnd) return { reason: 'stale_ticker' };
      until = Math.min(until, depthEnd, tickEnd);
      legs.push({ symbol, tick, book, fx: symbol === HYPERLIQUID ? this.fx.rate : '1' });
    }
    return { legs, until, qty: this.qty, generation: this.generation, now };
  }
}

function quoteLeg(leg, buy) {
  const { book, tick, fx, symbol } = leg;
  const walk = buy ? book.buy : book.sell;
  const top = buy ? tick.ask : tick.bid;
  const worse = (x, y) => buy ? Decimal.max(x, y) : Decimal.min(x, y);
  const price = worse(top, walk.vwapPrice);
  return { symbol, side: buy ? 'BUY' : 'SELL', price: price.toString(), usdt: price.mul(fx).toString(),
    fx, limit: worse(top, walk.worstPrice).toString(), top, vwap: walk.vwapPrice,
    depthTs: book.ts, depthSeq: book.recvSeq, tickerTs: tick.ts, tickerSeq: tick.recvSeq };
}

export function hasSize(snapshot, buyIndex) {
  return !snapshot.reason && Number(snapshot.legs[buyIndex].tick.askQty) >= Number(snapshot.qty)
    && Number(snapshot.legs[1 - buyIndex].tick.bidQty) >= Number(snapshot.qty);
}

// A worse ask and a worse bid bound both the one-level and depth spreads.
export function pricePair(snapshot, buyIndex, extraBps, exit = false, mark = false) {
  if (snapshot.reason) return { reason: snapshot.reason };
  if (!hasSize(snapshot, buyIndex)) return { reason: 'ticker_size' };
  const buyer = snapshot.legs[buyIndex];
  const seller = snapshot.legs[1 - buyIndex];
  // Cheap rejection far outside the boundary. Decimal arithmetic decides near it.
  if (!mark && Number(seller.tick.bid) * Number(seller.fx)
      < Number(buyer.tick.ask) * Number(buyer.fx) * (exit ? 0.999999 : 1.0001)) {
    return { reason: exit ? 'exit_spread' : 'gross_spread' };
  }
  const buy = quoteLeg(buyer, true);
  const sell = quoteLeg(seller, false);
  const gross = new Decimal(sell.usdt).minus(buy.usdt);
  if (!mark) {
    if (exit && gross.lt(0)) return { reason: 'exit_spread' };
    if (!exit) {
      if (gross.mul(10000).lt(new Decimal(buy.usdt).mul(2))) return { reason: 'gross_spread' };
      if (new Decimal(buy.limit).mul(buy.fx).plus(new Decimal(sell.limit).mul(sell.fx))
        .mul(snapshot.qty).mul('0.2012').gt(2000)) return { reason: 'margin' };
      const cost = new Decimal(buy.usdt).plus(sell.usdt).mul(2 * (5 + extraBps)).plus(buy.usdt);
      if (gross.mul(10000).lte(cost)) return { reason: 'net_edge' };
    }
  }
  return { buy, sell, buyIndex, at: snapshot.now, generation: snapshot.generation, qty: snapshot.qty };
}

export function decide(snapshot, extraBps, position = null) {
  if (position) return pricePair(snapshot, 1 - position.buyIndex, extraBps, true);
  const first = pricePair(snapshot, 0, extraBps);
  if (!first.reason) return first;
  const second = pricePair(snapshot, 1, extraBps);
  if (!second.reason) return second;
  if (first.reason === 'net_edge' || second.reason === 'net_edge') return { reason: 'net_edge' };
  return first.reason === 'ticker_size' ? second : first;
}
