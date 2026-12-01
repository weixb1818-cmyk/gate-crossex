import { closeSync, openSync, writeSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Decimal } from 'decimal.js';
import {
  resolveFeeScheduleFromSnapshot,
  runPhase1ReplayStream,
} from '../apps/backend/dist/phase1/replay.js';
import { CROSSEX_ETH_SYMBOLS, CrossExDepthGate } from '../apps/backend/dist/phase2/crossex-depth-gate.js';

const [directory, startUtc, endUtc] = process.argv.slice(2);
const startMs = Date.parse(startUtc ?? '');
const endMs = Date.parse(endUtc ?? '');
if (!directory || !startUtc?.endsWith('Z') || !endUtc?.endsWith('Z')
  || !Number.isFinite(startMs) || endMs - startMs !== 86_400_000) {
  throw new Error('Usage: node scripts/report-eth-crossex-shadow.mjs <capture directory> <start UTC> <end UTC> (24 hours)');
}

const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
const feeSnapshot = JSON.parse(await readFile(join(directory, 'fee-snapshot.json'), 'utf8'));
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
let fxFallbackFrames = 0;
const ledgerPath = join(directory, 'shadow-trades.ndjson');
const ledger = openSync(`${ledgerPath}.tmp`, 'w');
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
    delaysMs: [100],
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
    onEntrySignalGroup: (ageTier) => independentSignals.set(ageTier, (independentSignals.get(ageTier) ?? 0) + 1),
    onFinalizedRow: (row) => {
      if (row.decision === 'TRIGGERED') writeSync(ledger, `${JSON.stringify(row)}\n`);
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
    independent_entry_signals: independentSignals.get(summary.age_tier) ?? 0,
    net_including_valued_open_usdt: net,
    full_window_net_usdt: !coverage?.valid_overlap_ms || summary.unvalued_open_count > 0 ? null : net,
    coverage,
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
};
const reportPath = join(directory, 'shadow-report.json');
await writeFile(`${reportPath}.tmp`, `${JSON.stringify(report, null, 2)}\n`);
await rename(`${ledgerPath}.tmp`, ledgerPath);
await rename(`${reportPath}.tmp`, reportPath);
console.log(JSON.stringify(report, null, 2));
