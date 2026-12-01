import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { Decimal } from 'decimal.js';
import { walkOrderBookDepth } from '../apps/backend/dist/phase1/orderbook-state.js';
import { evaluateBookValidity } from '../apps/backend/dist/phase1/replay.js';

// Point-in-time audit of the fixed 24-hour ETH sample in strategy review §29.
const markets = {
  BINANCE: 'BINANCE_FUTURE_ETH_USDT',
  HYPERLIQUID: 'HYPERLIQUID_FUTURE_ETH_USDC',
};
const venueBySymbol = new Map(Object.entries(markets).map(([venue, symbol]) => [symbol, venue]));
const symbolHeaders = Object.values(markets).map((symbol) => `"symbol":"${symbol}"`);
const checkpoints = {
  entry_signal: 'trigger_ts',
  entry_arrival: 'exec_arrival_ts',
  exit_signal: 'exit_decision_ts',
  exit_arrival: 'exit_exec_arrival_ts',
};
const tickerMaxAgeMs = 2_000;
const money = (value) => new Decimal(value).toDecimalPlaces(8).toString();
const toUtc = (value) => new Date(value).toISOString();

function latestBookView(event) {
  const { a, b, ts } = event.payload;
  const positive = (levels) => levels.filter(([price, qty]) =>
    new Decimal(price).gt(0) && new Decimal(qty).gt(0));
  const asks = positive(a).sort(([left], [right]) => new Decimal(left).cmp(right));
  const bids = positive(b).sort(([left], [right]) => new Decimal(right).cmp(left));
  return { bids, asks, bestBid: bids[0], bestAsk: asks[0], recvTs: event.recvTs, sourceTs: ts };
}

function auditBook(event, ts, side, qty, ages) {
  const unknownDepth = { visible_qty_eth: null, vwap_native: null };
  if (!event) return { ...unknownDepth, status: 'MISSING_BOOK' };
  const { payload, recvTs } = event;
  const evidence = {
    recv_age_ms: ts - recvTs,
    source_age_ms: ts - payload.ts,
    sequence_first: payload.U,
    sequence_last: payload.u,
    ...unknownDepth,
  };
  // This capture has full Hyperliquid snapshots and unbridgeable Binance updates.
  if (!payload.snapshot) return { ...evidence, status: 'MISSING_SNAPSHOT_SEQUENCE_UNVERIFIED' };
  const view = latestBookView(event);
  const levels = side === 'BUY' ? view.asks : view.bids;
  const visible = levels.reduce((total, [, size]) => total.plus(size), new Decimal(0));
  const check = evaluateBookValidity(view, ts, ages, 'SYNCED');
  if (!check.valid) return { ...evidence, visible_qty_eth: visible.toString(), status: check.reason };
  const fill = walkOrderBookDepth(levels, qty);
  return {
    ...evidence,
    status: fill.fillable ? 'FILLABLE' : 'INSUFFICIENT_VISIBLE_DEPTH',
    visible_qty_eth: visible.toString(),
    vwap_native: fill.fillable ? fill.vwapPrice : null,
  };
}

function auditTicker(event, ts, side, qty, futureSourceToleranceMs) {
  if (!event) return { status: 'MISSING_TICKER' };
  const { bp, bs, ap, as, ts: sourceTs } = event.payload;
  const isBuy = side === 'BUY';
  const price = isBuy ? ap : bp;
  const size = isBuy ? as : bs;
  const evidence = {
    price_native: price,
    qty_eth: size,
    recv_age_ms: ts - event.recvTs,
    source_age_ms: sourceTs === undefined ? null : ts - sourceTs,
  };
  const validBbo = bp && ap && size && new Decimal(bp).gt(0) && new Decimal(bp).lt(ap);
  if (!validBbo || !Number.isFinite(sourceTs)) return { ...evidence, status: 'INVALID_TICKER' };
  const ticker = { bestBid: [bp, bs], bestAsk: [ap, as], sourceTs, recvTs: event.recvTs };
  const check = evaluateBookValidity(ticker, ts, {
    maxRecvAgeMs: tickerMaxAgeMs, maxSourceAgeMs: tickerMaxAgeMs, futureSourceToleranceMs,
  }, 'SYNCED');
  if (!check.valid) return { ...evidence, status: check.reason };
  return { ...evidence, status: new Decimal(size).gte(qty) ? 'COMPARABLE' : 'INSUFFICIENT_TICKER_SIZE' };
}

function sampleSpread(longSide, shortSide, longVenue, fx, fees, qty, isEntry, config) {
  if (longSide.status !== 'COMPARABLE' || shortSide.status !== 'COMPARABLE' || !fx) return {};
  const longPrice = new Decimal(longSide.price_native).times(longVenue === 'BINANCE' ? 1 : fx.rate);
  const shortPrice = new Decimal(shortSide.price_native).times(longVenue === 'BINANCE' ? fx.rate : 1);
  const spreadBps = shortPrice.minus(longPrice).div(longPrice).times(10_000);
  if (!isEntry) return { ticker_spread_bps: money(spreadBps) };
  const fee = {
    BINANCE: fees.binanceTakerFeeRate,
    HYPERLIQUID: fees.hyperliquidTakerFeeRate,
  };
  const shortVenue = longVenue === 'BINANCE' ? 'HYPERLIQUID' : 'BINANCE';
  const notional = longPrice.times(qty);
  const scenarioExitCost = notional.times(new Decimal(config.takeProfitBps)
    .plus(config.scenarioExitDepthBufferBps)).div(10_000);
  const roundtripFee = longPrice.times(fee[longVenue]).plus(shortPrice.times(fee[shortVenue])).times(qty).times(2);
  const estimatedNet = shortPrice.minus(longPrice).times(qty).minus(roundtripFee).minus(scenarioExitCost);
  const passes = spreadBps.gte(2) && estimatedNet.gt(notional.times(config.minNetEntryBps).div(10_000));
  return {
    ticker_spread_bps: money(spreadBps),
    ticker_entry_est_net_usdt: money(estimatedNet),
    ticker_entry_gate: passes ? 'PASSES_AT_BBO' : 'FAILS_AT_BBO',
  };
}

function sampleCheckpoint(point, books, tickers, fx, config) {
  const { trade, ts, name } = point;
  const isEntry = name.startsWith('entry_');
  const values = { utc: toUtc(ts), fx_usdc_usdt: fx?.rate, fx_source: fx?.source, fx_recv_age_ms: fx ? ts - fx.recvTs : null };
  const tickerByVenue = {};
  for (const venue of Object.keys(markets)) {
    const side = (trade.long_venue === venue) === isEntry ? 'BUY' : 'SELL';
    const ages = {
      maxRecvAgeMs: venue === 'BINANCE' ? config.bnMaxRecvAgeMs : 15_000,
      maxSourceAgeMs: venue === 'BINANCE' ? config.bnMaxSourceAgeMs : 15_000,
      futureSourceToleranceMs: config.futureSourceToleranceMs,
    };
    const book = auditBook(books.get(venue), ts, side, trade.planned_qty, ages);
    const ticker = auditTicker(tickers.get(venue), ts, side, trade.planned_qty, config.futureSourceToleranceMs);
    tickerByVenue[venue] = ticker;
    const prefix = venue.toLowerCase();
    values[`${prefix}_side`] = side;
    for (const [field, value] of Object.entries(book)) values[`${prefix}_book_${field}`] = value;
    for (const [field, value] of Object.entries(ticker)) values[`${prefix}_ticker_${field}`] = value;
  }
  Object.assign(values, sampleSpread(tickerByVenue[trade.long_venue], tickerByVenue[trade.short_venue],
    trade.long_venue, fx, config.fees, trade.planned_qty, isEntry, config));
  return Object.fromEntries(Object.entries(values).map(([field, value]) => [`${name}_${field}`, value]));
}

function csvField(value) {
  const text = String(value ?? '');
  return /[,"\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const [eventsPath, scorecardPath, outputPath] = process.argv.slice(2);
if (!eventsPath || !scorecardPath || !outputPath) {
  throw new Error('Usage: node scripts/audit-crossex-execution.mjs <events.ndjson> <scorecard.json> <output.csv>');
}
const { config, rows } = JSON.parse(await readFile(scorecardPath, 'utf8'));
const trades = rows.filter((row) => row.decision === 'TRIGGERED' && !row.is_open_at_end
  && row.age_tier === 'hl_15000ms_bn_15000ms' && row.entry_bps_threshold === '2'
  && row.strategy_version === 'vwap_taker_v2' && row.delay_ms === 100);
trades.sort((a, b) => a.trigger_ts - b.trigger_ts);
if (trades.length !== 18 || new Set(trades.map((trade) => trade.opportunity_id)).size !== 18
  || config.fees.source !== 'public_fee_schedule' || config.fees.binanceTakerFeeRate !== '0.0005'
  || config.fees.hyperliquidTakerFeeRate !== '0.0005' || config.plannedQtyEth !== '0.500'
  || config.takeProfitBps !== '0' || config.scenarioExitDepthBufferBps !== '1'
  || config.minNetEntryBps !== '0' || config.bnMaxRecvAgeMs !== 15_000 || config.bnMaxSourceAgeMs !== 15_000) {
  throw new Error('Expected the frozen 18-trade ETH public VIP0 scorecard from review §27');
}
const points = trades.flatMap((trade) => Object.entries(checkpoints).map(([name, timeField]) => {
  const ts = trade[timeField];
  if (!Number.isSafeInteger(ts)) throw new Error(`Missing timestamp ${timeField} for ${trade.opportunity_id}`);
  return { trade, name, ts, isSignal: name.endsWith('_signal') };
})).sort((a, b) => a.ts - b.ts || Number(b.isSignal) - Number(a.isSignal));
const output = new Map(trades.map((trade) => [trade.opportunity_id, {
  opportunity_id: trade.opportunity_id,
  direction: trade.direction,
  qty_eth: trade.planned_qty,
  crossex_result: 'INSUFFICIENT_EVIDENCE',
  native_net_usdt: trade.roundtrip_net_pnl_usd,
  crossex_path_net_usdt: null,
  account_net_usdt: null,
  native_entry_long_fee_usdt: trade.entry_long_fill.feeUsdt,
  native_entry_short_fee_usdt: trade.entry_short_fill.feeUsdt,
  native_exit_long_fee_usdt: trade.exit_long_fill.feeUsdt,
  native_exit_short_fee_usdt: trade.exit_short_fill.feeUsdt,
  native_total_fees_usdt: trade.fees_4leg_usd,
  native_funding_net_usdt: trade.funding_net_usd,
  native_funding_legs: JSON.stringify(trade.funding_legs),
  crossex_entry_long_fee_usdt: null,
  crossex_entry_short_fee_usdt: null,
  crossex_exit_long_fee_usdt: null,
  crossex_exit_short_fee_usdt: null,
  crossex_funding_net_usdt: null,
  borrowing_cost_assumption_usdt: '0',
  binance_public_taker_bps: '5',
  hyperliquid_public_taker_bps: '5',
}]));
const frames = Object.fromEntries(Object.keys(markets).map((venue) => [venue, { snapshots: 0, deltas: 0, deltasWithPu: 0 }]));
const books = new Map();
const tickers = new Map();
const rawHash = createHash('sha256');
const input = createReadStream(eventsPath);
input.on('data', (chunk) => rawHash.update(chunk));
const lines = createInterface({ input, crlfDelay: Infinity });
let index = 0;
let fx = null;
let connection = null;
let previousTs = 0;
let eventCount = 0;
const capture = () => {
  const point = points[index++];
  Object.assign(output.get(point.trade.opportunity_id), sampleCheckpoint(point, books, tickers, fx, config));
};
for await (const line of lines) {
  if (!line) continue;
  eventCount += 1;
  const header = line.slice(0, 240);
  if (!(header.startsWith('{"type":"cx_raw",') && symbolHeaders.some((symbol) => header.includes(symbol))
    && (header.includes('"channel":"ticker"') || header.includes('"channel":"order_book_update"')))
    && !header.startsWith('{"type":"fx_rate",')
    && !(header.startsWith('{"type":"conn_event",') && header.includes('"venue":"CROSSEX"'))) continue;
  const event = JSON.parse(line);
  if (event.recvTs < previousTs) throw new Error('CrossEx audit input goes backward in receive time');
  previousTs = event.recvTs;
  while (index < points.length && (points[index].ts < event.recvTs
    || (points[index].ts === event.recvTs && points[index].isSignal))) capture();
  if (event.type === 'fx_rate') {
    fx = event;
  } else if (event.type === 'conn_event') {
    if (event.status === 'open' || event.connGen === connection) {
      connection = event.status === 'open' ? event.connGen : null;
      books.clear();
      tickers.clear();
    }
  } else if (event.connGen === connection) {
    const venue = venueBySymbol.get(event.symbol);
    if (event.channel === 'ticker') {
      tickers.set(venue, event);
    } else {
      const stats = frames[venue];
      if (event.payload.snapshot) stats.snapshots += 1;
      else {
        stats.deltas += 1;
        if (event.payload.pu !== undefined) stats.deltasWithPu += 1;
      }
      books.set(venue, event);
    }
  }
}
while (index < points.length) capture();
const sha256 = rawHash.digest('hex');
if (sha256 !== 'c79310a3129c3f0b925e9e1c7fc6c10343327592545959145f983dbe982eb6ab'
  || frames.BINANCE.snapshots !== 0 || frames.BINANCE.deltas === 0
  || frames.HYPERLIQUID.snapshots === 0 || frames.HYPERLIQUID.deltas !== 0) {
  throw new Error('Capture does not match the fixed snapshot coverage of review §29');
}

const audited = [...output.values()];
const coverage = {};
for (const name of Object.keys(checkpoints)) {
  const tally = (field) => audited.reduce((counts, row) => {
    const key = row[`${name}_${field}`] ?? 'UNAVAILABLE';
    return { ...counts, [key]: (counts[key] ?? 0) + 1 };
  }, {});
  coverage[name] = {
    binanceBook: tally('binance_book_status'),
    hyperliquidBook: tally('hyperliquid_book_status'),
    tickerPairs: audited.filter((row) => row[`${name}_ticker_spread_bps`] !== undefined).length,
    tickerEntryGate: name.startsWith('entry_') ? tally('ticker_entry_gate') : undefined,
  };
}
const stageNames = Object.keys(checkpoints);
const columns = [
  ...Object.keys(audited[0]).filter((column) => !stageNames.some((stage) => column.startsWith(`${stage}_`))),
  ...stageNames.flatMap((stage) => [...new Set(audited.flatMap((row) =>
    Object.keys(row).filter((column) => column.startsWith(`${stage}_`))))]),
];
const csv = [columns.join(','), ...audited.map((row) => columns.map((key) => csvField(row[key])).join(','))];
await writeFile(outputPath, `${csv.join('\n')}\n`);
console.log(JSON.stringify({ sha256, eventCount, frames, coverage, trades: audited.length }, null, 2));
