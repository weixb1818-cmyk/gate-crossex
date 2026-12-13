import test from 'node:test';
import assert from 'node:assert/strict';
import { PairMarket, BINANCE, HYPERLIQUID, decide, pricePair } from './eth-pair.mjs';
import { EthReplay, accountTrade } from './eth-replay.mjs';

const t = 100000;
const conn = { type: 'conn_event', venue: 'CROSSEX', connGen: 1, status: 'open' };
const fx = { type: 'fx_rate', pair: 'USDC_USDT', source: 'gate_spot_ticker', rate: '1' };
function quotes(s, bp, ap) {
  return [{ channel: 'ticker', payload: { s, bp, ap, ts: t, bs: '1', as: '1' } },
    { channel: 'order_book_20', payload: { s, ts: t, b: [[bp, '1']], a: [[ap, '1']] } }]
    .map(e => ({ ...e, type: 'cx_raw', symbol: s, connGen: 1 }));
}
function seed(target, bid = '1004') {
  const list = [conn, fx, ...quotes(BINANCE, '999', '1000'), ...quotes(HYPERLIQUID, bid, '1005')];
  list.forEach((e, i) => target.apply({ ...e, recvTs: t, recvSeq: i + 1 }));
  return target;
}
test('missing leg, stale generation and disconnect invalidate quotes', () => {
  const m = seed(new PairMarket());
  m.apply({ ...conn, status: 'close' });
  assert.equal(m.snapshot(t, 5000).reason, 'disconnected');
  m.apply({ ...conn, connGen: 2 });
  assert.equal(m.apply(quotes(BINANCE, '999', '1000')[0]), false);
  assert.equal(m.snapshot(t, 5000).reason, 'missing_quote');
});
test('inclusive receipt, source and FX age boundaries', () => {
  const m = seed(new PairMarket());
  assert.ok(decide(m.snapshot(t + 2000, 5000), 1).buy);
  assert.equal(m.snapshot(t + 2001, 5000).reason, 'stale_ticker');
  m.books.get(HYPERLIQUID).ts -= 5001;
  assert.equal(m.snapshot(t, 5000).reason, 'stale_depth');
  assert.ok(m.snapshot(t, 10000).legs);
  m.books.get(HYPERLIQUID).ts = t + 2001;
  assert.equal(m.snapshot(t, 5000).reason, 'future_quote');
  assert.equal(m.snapshot(t + 60001, 5000).reason, 'invalid_fx');
  m.apply({ ...fx, source: 'parity_fallback', recvTs: t });
  assert.equal(m.snapshot(t, 5000).reason, 'invalid_fx');
});
test('insufficient ticker and insufficient exit depth prevent entry', () => {
  const m = seed(new PairMarket());
  m.ticks.get(BINANCE).askQty = '0.499';
  assert.equal(pricePair(m.snapshot(t, 5000), 0, 1).reason, 'ticker_size');
  const book = quotes(BINANCE, '999', '1000')[1];
  book.payload.b[0][1] = '0.499';
  m.apply({ ...book, recvTs: t });
  assert.equal(m.snapshot(t, 5000).reason, 'shallow_depth');
});
test('worse of depth and ticker, friction affects entry and accounting', () => {
  const m = seed(new PairMarket(), '1002.3');
  const s = m.snapshot(t, 5000);
  const entry = decide(s, 0);
  assert.equal(entry.buy.symbol, BINANCE);
  assert.equal(decide(s, 1).reason, 'net_edge');
  m.ticks.get(HYPERLIQUID).bid = '1004';
  assert.equal(decide(s, 0).sell.price, '1002.3');
  const exit = pricePair(s, 1, 0, true, true);
  assert.equal(accountTrade(entry, exit, 1, []).friction, '0.200315');
  assert.equal(accountTrade(entry, { ...exit, at: 3600001 }, 0, []).net, null);
});
test('arrival precedes same-ms new quote, rejects later arrival', () => {
  const replay = seed(new EthReplay(t, t + 1500));
  const tick = quotes(HYPERLIQUID, '998', '999')[0];
  replay.apply({ ...tick, recvTs: t + 100, recvSeq: 7 });
  assert.throws(() => replay.apply({ ...tick, recvTs: t + 100, recvSeq: 7 }));
  const results = replay.finish();
  assert.equal(results.length, 18);
  assert.equal(results[0].summary.open, true);
  assert.equal(results[1].summary.arrivalsRejected.gross_spread, 1);
  assert.equal(results[1].summary.full, '0');
});
test('disconnected at arrival, and in-flight at cutoff', () => {
  const replay = seed(new EthReplay(t, t + 200));
  replay.apply({ ...conn, status: 'close', recvTs: t + 1, recvSeq: 7 });
  const results = replay.finish();
  assert.equal(results[0].summary.arrivalsRejected.disconnected, 1);
  assert.equal(results[1].summary.verdict, 'INCOMPLETE');
});
