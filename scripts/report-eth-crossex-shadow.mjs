import { closeSync, openSync, writeSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import {
  resolveFeeScheduleFromSnapshot,
  runPhase1ReplayStream,
} from '../apps/backend/dist/phase1/replay.js';
import { CROSSEX_ETH_SYMBOLS, CrossExDepthGate } from '../apps/backend/dist/phase2/crossex-depth-gate.js';

const [directory, startUtc, endUtc, mode, ...extraArgs] = process.argv.slice(2);
const independent = mode === '--independent';
const startMs = Date.parse(startUtc ?? '');
const endMs = Date.parse(endUtc ?? '');
if (!directory || !startUtc?.endsWith('Z') || !endUtc?.endsWith('Z')
  || !Number.isFinite(startMs) || endMs - startMs !== 86_400_000
  || (mode !== undefined && !independent) || extraArgs.length) {
  throw new Error('Usage: node scripts/report-eth-crossex-shadow.mjs <capture directory> <start UTC> <end UTC> [--independent]');
}

const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
const feeSnapshotBytes = await readFile(join(directory, 'fee-snapshot.json'));
if (independent && createHash('sha256').update(feeSnapshotBytes).digest('hex')
  !== 'f502799dde5400430811fe283f9b2c21cf482f221d98cb7ccd8e9220cd91b9bb') {
  throw new Error('Independent window fee snapshot differs from the preregistered file');
}
const feeSnapshot = JSON.parse(feeSnapshotBytes);
const fees = resolveFeeScheduleFromSnapshot(feeSnapshot);
if (fees.source !== 'public_fee_schedule' || fees.binanceTakerFeeRate !== '0.0005'
  || fees.hyperliquidTakerFeeRate !== '0.0005') {
  throw new Error('Expected the preregistered public CrossEx VIP 0 fee scenario');
}
if (Date.parse(manifest.startedAtIso) < startMs || Date.parse(manifest.endedAtIso) < endMs) {
  throw new Error('Recorder did not complete the preregistered window; retain the capture for incident review');
}

const quantity = '0.500';
const depth = new CrossExDepthGate().replayBooks(quantity);
const hlSnapshotSourceAgesMs = [];
const independentSignals = new Map();
const scenarioKey = (ageTier, delayMs) => `${ageTier}:${delayMs}`;
const hourMs = 3_600_000;
const utcHour = (ts) => Math.floor(ts / hourMs) * hourMs;
const hourlyCoverage = new Map();
const closedRows = new Map();
const ageBandLabels = ['<=5s', '(5,10]s', '(10,15]s'];

function addOverlap(ageTier, start, end) {
  if (!hourlyCoverage.has(ageTier)) hourlyCoverage.set(ageTier, new Map());
  const hours = hourlyCoverage.get(ageTier);
  for (let ts = start; ts < end;) {
    const hour = utcHour(ts);
    const until = Math.min(end, hour + hourMs);
    hours.set(hour, (hours.get(hour) ?? 0) + until - ts);
    ts = until;
  }
}

function addClosedRow(row) {
  const key = scenarioKey(row.age_tier, row.delay_ms);
  if (!closedRows.has(key)) {
    closedRows.set(key, { best: null, net: new Decimal(0), gross: new Decimal(0), hours: new Map(), bands: new Map() });
  }
  const totals = closedRows.get(key);
  const net = new Decimal(row.roundtrip_net_pnl_usd);
  totals.net = totals.net.plus(net);
  totals.gross = totals.gross.plus(row.contract_spread_pnl_usd);
  totals.best = totals.best === null ? net : Decimal.max(totals.best, net);
  const hour = utcHour(row.exit_exec_arrival_ts);
  totals.hours.set(hour, (totals.hours.get(hour) ?? new Decimal(0)).plus(net));

  const entry = [row.entry_long_fill, row.entry_short_fill].find((fill) => fill?.venue === 'HYPERLIQUID');
  const exit = [row.exit_long_fill, row.exit_short_fill].find((fill) => fill?.venue === 'HYPERLIQUID');
  if (!entry || !exit) throw new Error(`Closed position lacks Hyperliquid fills: ${row.opportunity_id}`);
  const age = Math.max(entry.execTs - entry.bookSourceTs, exit.execTs - exit.bookSourceTs);
  if (age > 15_000) throw new Error(`Closed position exceeded the registered source age: ${row.opportunity_id}`);
  const band = ageBandLabels[age <= 5_000 ? 0 : age <= 10_000 ? 1 : 2];
  const bucket = totals.bands.get(band) ?? { closed: 0, net: new Decimal(0) };
  totals.bands.set(band, { closed: bucket.closed + 1, net: bucket.net.plus(net) });
}

function independentMetrics(summary) {
  const totals = closedRows.get(scenarioKey(summary.age_tier, summary.delay_ms));
  const hours = hourlyCoverage.get(summary.age_tier);
  const hourly = [];
  for (let hour = utcHour(startMs); hour < endMs; hour += hourMs) {
    const from = Math.max(hour, startMs);
    const until = Math.min(hour + hourMs, endMs);
    hourly.push({
      start_utc: new Date(from).toISOString(),
      end_utc: new Date(until).toISOString(),
      window_ms: until - from,
      valid_overlap_ms: hours?.get(hour) ?? 0,
      realized_closed_net_usdt: totals?.hours.get(hour)?.toString() ?? '0',
    });
  }
  return {
    hourly,
    realized_closed_contract_spread_pnl_usdt: totals?.gross.toString() ?? '0',
    best_closed_net_usdt: totals?.best?.toString() ?? null,
    realized_closed_net_ex_best_usdt: totals ? totals.net.minus(totals.best).toString() : null,
    hyperliquid_fill_age_bands: ageBandLabels.map((band) => ({
      band,
      closed: totals?.bands.get(band)?.closed ?? 0,
      realized_closed_net_usdt: totals?.bands.get(band)?.net.toString() ?? '0',
    })),
  };
}

let fxFallbackFrames = 0;
const ledgerPath = join(directory, 'shadow-trades.ndjson');
const ledger = openSync(`${ledgerPath}.tmp`, 'w');
const independentRunId = `eth-crossex-independent-${new Date(startMs).toISOString()}`;
let result;
try {
  result = await runPhase1ReplayStream(join(directory, 'events.ndjson'), {
    plannedQtyEth: quantity,
    budgetUsdt: '2000',
    assumedLeverage: '5',
    entryBpsList: ['2'],
    takeProfitBps: '0',
    scenarioExitDepthBufferBps: '1',
    minNetEntryBps: '0',
    bnMaxRecvAgeMs: 15_000,
    bnMaxSourceAgeMs: 15_000,
    hlMaxAgeMsList: [5_000, 10_000, 15_000],
    futureSourceToleranceMs: 2_000,
    delaysMs: independent ? [100, 250, 500] : [100],
    fees,
  }, {
    window: { startMs, endMs },
    strategyVersions: ['vwap_taker_v2'],
    retainRowsInMemory: false,
    bookSource: {
      book: depth.book,
      processEvent: (event) => {
        if (event.type === 'cx_raw' && event.channel === 'order_book_20'
          && event.symbol === CROSSEX_ETH_SYMBOLS[1] && Number.isSafeInteger(event.payload.ts)) {
          hlSnapshotSourceAgesMs.push(event.recvTs - event.payload.ts);
        }
        if (event.type === 'fx_rate' && event.source === 'parity_fallback') fxFallbackFrames += 1;
        return depth.processEvent(event);
      },
    },
    onEntrySignalGroup: (ageTier, delayMs) => {
      const key = scenarioKey(ageTier, delayMs);
      independentSignals.set(key, (independentSignals.get(key) ?? 0) + 1);
    },
    ...(independent ? { onValidOverlap: addOverlap } : {}),
    onFinalizedRow: (row) => {
      if (row.decision !== 'TRIGGERED') return;
      const ledgerRow = independent ? { ...row, run_id: independentRunId } : row;
      writeSync(ledger, `${JSON.stringify(ledgerRow)}\n`);
      if (independent && !row.is_open_at_end) addClosedRow(row);
    },
  });
} finally {
  closeSync(ledger);
}
if (result.timelineDiagnostics.eventsProcessed !== manifest.totalEvents) {
  throw new Error('Preregistered capture event count does not match the recorder manifest');
}

hlSnapshotSourceAgesMs.sort((a, b) => a - b);
const percentile = (p) => hlSnapshotSourceAgesMs[Math.ceil(p * hlSnapshotSourceAgesMs.length) - 1] ?? null;
const sourceAge = {
  sampling: 'One sample per received Hyperliquid CrossEx order_book_20 frame with a source timestamp.',
  count: hlSnapshotSourceAgesMs.length,
  minMs: hlSnapshotSourceAgesMs[0] ?? null,
  p50Ms: percentile(0.5),
  p90Ms: percentile(0.9),
  p95Ms: percentile(0.95),
  p99Ms: percentile(0.99),
  maxMs: percentile(1),
  within5s: hlSnapshotSourceAgesMs.filter((age) => age >= -2000 && age <= 5000).length,
  within10s: hlSnapshotSourceAgesMs.filter((age) => age >= -2000 && age <= 10_000).length,
  within15s: hlSnapshotSourceAgesMs.filter((age) => age >= -2000 && age <= 15_000).length,
};
const tiers = result.summaries.map((summary) => {
  const coverage = result.timelineDiagnostics.coverageByAgeTier.find((tier) => tier.age_tier === summary.age_tier);
  const net = new Decimal(summary.realized_roundtrip_pnl_usd).plus(summary.mark_to_close_open_pnl_usd).toString();
  return {
    ...summary,
    independent_entry_signals: independentSignals.get(scenarioKey(summary.age_tier, summary.delay_ms)) ?? 0,
    net_including_valued_open_usdt: net,
    full_window_net_usdt: !coverage?.valid_overlap_ms || summary.unvalued_open_count > 0 ? null : net,
    coverage,
    ...(independent ? independentMetrics(summary) : {}),
  };
});
const report = {
  startUtc, endUtc, simulated: true, liveOpenNotionalCapUsd: '0',
  accountRatesStatus: 'pending', accountNetUsdt: null,
  recordedStartUtc: manifest.startedAtIso,
  recorderStoppedUtc: manifest.endedAtIso,
  quoteSource: 'CrossEx order_book_20',
  fundingSource: 'Recorded native settlement records',
  borrowingCostAssumptionUsdt: '0',
  fxFallbackFrames,
  eventCount: result.timelineDiagnostics.eventsProcessed,
  hyperliquidSnapshotSourceAge: sourceAge,
  config: result.config,
  tiers,
  inFlightOrdersAtEnd: result.inFlightOrdersAtEnd,
  unvaluedOpenPositions: result.unvaluedOpenPositions,
  ...(independent ? { independentWindow: true } : {}),
};
const reportPath = join(directory, 'shadow-report.json');
await writeFile(`${reportPath}.tmp`, `${JSON.stringify(report, null, 2)}\n`);
await rename(`${ledgerPath}.tmp`, ledgerPath);
await rename(`${reportPath}.tmp`, reportPath);
console.log(JSON.stringify(report, null, 2));
