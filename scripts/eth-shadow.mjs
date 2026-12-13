import Database from 'better-sqlite3';
import { Decimal } from 'decimal.js';
import { SimulatedCrossExGateway } from '../apps/backend/dist/phase2/shadow-gateway.js';
import { Planner, intent } from './eth-planner.mjs';
import { pricePair } from './eth-pair.mjs';
import { bills } from './eth-bills.mjs';

const D = x => new Decimal(x);
const signed = f => D(f.qty).mul(f.side === 'BUY' ? 1 : -1);
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const initial = config => ({ config, at: 0, lock: null, pending: null, position: null, reservation: null,
  plans: [], orders: [], fills: [], intervals: [], settlements: [], rejected: {}, accepted: 0, repairedEth: '0' });

export class Shadow {
  constructor(path, config, options = {}) {
    this.db = new Database(path, { timeout: 500, fileMustExist: !!options.inspect });
    try {
      this.db.pragma('locking_mode = EXCLUSIVE');
      this.db.pragma('synchronous = FULL');
      this.db.exec('CREATE TABLE IF NOT EXISTS journal(id INTEGER PRIMARY KEY, payload TEXT NOT NULL)');
      const row = this.db.prepare('SELECT payload FROM journal WHERE id=1').get();
      if (options.inspect) assert(row, 'empty_journal');
      else assert(!row, 'existing_journal_use_status');
      this.s = row ? JSON.parse(row.payload) : initial(config);
      this.planner = new Planner(this.s.config);
      this.gateway = new SimulatedCrossExGateway({ nowMs: () => this.s.at });
      this.write = this.db.prepare('INSERT OR REPLACE INTO journal VALUES(1,?)');
      if (row) {
        if (this.s.pending && this.s.lock !== 'position_mismatch') this.s.lock = 'restart_pending_reconcile';
        else if (this.s.position) this.s.lock = 'restart_position_reconcile';
      } else this.save();
      this.inspect = !!options.inspect;
    } catch (error) { this.db.close(); throw error; }
  }

  save() { this.write.run(JSON.stringify(this.s)); }
  close() { if (!this.inspect) this.save(); this.db.close(); }
  quantity(symbol) {
    return this.s.fills.filter(f => !symbol || f.symbol === symbol)
      .reduce((v, f) => v.plus(signed(f)), D(0));
  }
  report() {
    const s = this.s;
    const residual = this.quantity();
    const unknown = s.orders.some(o => o.state === 'SUBMITTING') || s.lock === 'position_mismatch';
    return { mode: 'SHADOW', liveCapUsdt: 0, at: s.at, decisions: s.accepted, rejected: s.rejected,
      orderCount: s.orders.length, fillCount: s.fills.length, pending: s.pending?.id ?? null,
      lock: s.lock, intervention: !!s.lock || !!s.pending || !residual.eq(0), residualEth: unknown ? null : residual.toString(),
      repairedEth: s.repairedEth, reservedUsdt: s.reservation?.reservedMarginUsd ?? '0',
      intervals: s.intervals, ...bills(s, s.at) };
  }

  async reconcile() {
    const open = await this.gateway.queryOpenOrders();
    assert(!open.length, 'open_order');
    const positions = await this.gateway.queryPositions();
    for (const symbol of this.planner.market.symbols) {
      const p = positions.find(v => v.symbol === symbol);
      const amount = p ? D(p.position_qty).mul(p.position_side === 'SHORT' ? -1 : 1) : D(0);
      assert(this.quantity(symbol).eq(amount), 'position_mismatch');
    }
  }

  record(trade, order) {
    const s = this.s;
    const key = trade.order_id + '/' + trade.transaction_id;
    const known = s.fills.find(f => f.key === key);
    if (known) {
      assert(['symbol','side','qty','price','fee'].every(k => known[k] === trade[k]), 'conflicting_duplicate');
      return false;
    }
    assert(trade.symbol === order.request.symbol && trade.side === order.request.side
      && trade.text === order.request.text && D(trade.qty).gt(0), 'unexpected_trade');
    assert(D(trade.qty).mul(trade.price).mul('0.0005').toDecimalPlaces(8).eq(trade.fee), 'fee_mismatch');
    const at = Number(trade.create_time);
    const prev = this.quantity();
    const fill = { ...trade, key, at, fx: order.fx };
    s.fills.push(fill);
    if (order.repair) s.repairedEth = D(s.repairedEth).plus(fill.qty).toString();
    const net = prev.plus(signed(fill));
    if (!prev.eq(0)) {
      const last = s.intervals.at(-1);
      last.until = at;
      last.durationMs = at - last.from;
    }
    if (!net.eq(0)) {
      s.intervals.push({ from: at, until: null, durationMs: null, signedEth: net.toString(),
        notionalUsdt: net.abs().mul(fill.price).mul(fill.fx).toString() });
    }
    assert(trade.side === 'BUY' ? D(trade.price).lte(order.request.price) : D(trade.price).gte(order.request.price),
      'protection_breach');
    return true;
  }

  async submit(request, leg, repair = false) {
    const s = this.s;
    if (request.reduce_only === 'true') {
      const current = this.quantity(request.symbol);
      assert(current.mul(request.side === 'SELL' ? 1 : -1).gte(request.qty), 'would_reverse_position');
    }
    const order = { request, fx: leg.fx, repair, at: s.at, state: 'SUBMITTING' };
    s.orders.push(order);
    this.save();
    let id = request.text;
    try {
      const ack = await this.gateway.createOrder({}, request);
      id = ack.order_id;
    } catch {
      order.ambiguous = true;
    }
    order.lookup = id;
    this.save();
    let result = await this.gateway.queryOrder({}, id);
    if (['NEW', 'OPEN', 'PARTIALLY_FILLED'].includes(result.state)) {
      await this.gateway.cancelOrder({}, result.order_id);
      result = await this.gateway.queryOrder({}, result.order_id);
      order.cancelled = true;
    }
    assert(['FILLED', 'CANCELLED'].includes(result.state), 'nonterminal');
    order.state = result.state;
    order.remote = result;
    const trades = this.gateway.trades.filter(f => f.order_id === result.order_id);
    for (const f of trades) this.record(f, order);
    const qty = s.fills.filter(f => f.order_id === result.order_id).reduce((v, f) => v.plus(f.qty), D(0));
    assert(qty.eq(result.executed_qty) && qty.lte(request.qty), 'unconfirmed_quantity');
    this.save();
    await this.reconcile();
    return qty;
  }

  async execute(order, quote) {
    const s = this.s;
    const market = this.planner.market;
    const first = await this.submit(order.requests[0], quote.buy);
    let hedged = D(0);
    if (first.gt(0) && market.connected && market.generation === quote.generation) {
      let req;
      try {
        req = intent(s.config, { ...quote.sell, limit: order.requests[1].price }, first, order.id + '-1', s.at, order.exit);
      } catch { /* Off-step or below minimum. Repair the first leg only. */ }
      if (req) hedged = await this.submit(req, quote.sell);
    }
    const unmatched = first.minus(hedged);
    if (unmatched.gt(0)) {
      // If the market dropped mid-dispatch, only the bounded reduce-only fallback is allowed.
      const leg = order.exit ? quote.sell : quote.reverse?.sell;
      assert(leg, 'no_repair_quote');
      const req = intent(s.config, leg, unmatched, order.id + '-repair', s.at, true);
      const fixed = await this.submit(req, leg, true);
      if (fixed.lt(unmatched)) s.lock = 'repair_incomplete';
    }
    await this.reconcile();
    if (!this.quantity().eq(0)) s.lock = 'repair_incomplete';
    if (!s.lock) {
      const remaining = order.exit ? D(order.qty).minus(first) : hedged;
      if (remaining.gt(0)) {
        s.position = { buyIndex: order.exit ? s.position.buyIndex : quote.buyIndex, qty: remaining.toString() };
        const ratio = remaining.div(order.qty);
        for (const k of ['plannedNotionalUsd', 'reservedMarginUsd']) {
          s.reservation[k] = D(s.reservation[k]).mul(ratio).toDecimalPlaces(8).toString();
        }
      } else {
        s.position = null;
        s.reservation = null;
      }
    }
    s.pending = null;
    this.save();
  }

  reject(reason) { this.s.rejected[reason] = (this.s.rejected[reason] ?? 0) + 1; }

  async accept(event) {
    assert(!this.inspect, 'inspection_only');
    const s = this.s;
    const p = this.planner;
    if (s.lock) return;
    try {
      p.checkReceipt(event);
      const order = s.pending;
      if (order && order.arrival <= event.recvTs) {
        s.at = order.arrival;
        const quote = p.arrival(order);
        if (quote.reason) {
          s.plans.at(-1).arrivalRejection = quote.reason;
          this.reject('arrival_' + quote.reason);
          s.pending = null;
          if (!s.position) s.reservation = null;
          this.save();
        } else {
          const snap = p.market.snapshot(s.at, s.config.ageMs);
          const reverse = pricePair(snap, 1 - quote.buyIndex, s.config.extraBps, true, true);
          if (!reverse.reason) quote.reverse = reverse;
          s.plans.at(-1).arrivalQuote = quote;
          await this.execute(order, quote);
        }
      }
      s.at = event.recvTs;
      if (event.type === 'funding_settled' && !event.isHistoricalBackfill
        && !s.settlements.some(r => r.venue === event.venue && r.settlementTime === event.settlementTime)) {
        s.settlements.push(event);
        this.save();
      }
      if (!p.accept(event) || s.lock || s.pending) return;
      const plan = p.plan(s.position);
      if (plan.reason) { this.reject(plan.reason); return; }
      await this.reconcile();
      assert(this.quantity().eq(0), 'residual_exposure');
      if (!s.position) {
        assert(!s.reservation && this.quantity(plan.signal.buy.symbol).eq(0), 'not_flat');
        s.reservation = plan.reservation;
      }
      s.plans.push(structuredClone(plan));
      s.pending = plan;
      s.accepted++;
      this.save();
    } catch (error) {
      s.lock = error.message;
      this.save();
      throw error;
    }
  }
}
