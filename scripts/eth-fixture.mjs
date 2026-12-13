import { BINANCE, HYPERLIQUID } from './eth-pair.mjs';

// Synthetic prices, FX and settlements. No market observation is encoded here.
export function fixture() {
  const events = [];
  const hour = Date.UTC(2026, 11, 14, 8);
  let now = hour - 1000;
  const push = e => events.push({ ...e, recvTs: now, recvSeq: events.length + 1 });
  function quote(s, bp, ap) {
    const raw = { type: 'cx_raw', symbol: s, connGen: 1 };
    push({ ...raw, channel: 'ticker', payload: { s, ts: now, bp, ap, bs: '2', as: '2' } });
    push({ ...raw, channel: 'order_book_20', payload: { s, ts: now, b: [[bp, '2']], a: [[ap, '2']] } });
  }
  push({ type: 'conn_event', venue: 'CROSSEX', connGen: 1, status: 'open' });
  push({ type: 'fx_rate', source: 'gate_spot_ticker', pair: 'USDC_USDT', rate: '1' });
  quote(BINANCE, '1699.99', '1700');
  quote(HYPERLIQUID, '1706', '1706.1');
  now = hour + 1;
  const settlement = { type: 'funding_settled', settlementTime: hour, isHistoricalBackfill: false };
  push({ ...settlement, venue: 'BINANCE', fundingRate: '0.0001', markPrice: '1700' });
  push({ ...settlement, venue: 'HYPERLIQUID', fundingRate: '0.00002', nearestOraclePriceUsdc: '1705',
    nearestFxUsdcUsdt: '1', nearestFxSource: 'gate_spot_ticker' });
  quote(HYPERLIQUID, '1699.7', '1699.8');
  now = hour + 600;
  push({ type: 'clock' });
  return events;
}
