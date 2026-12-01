import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { CrossExDepthGate } from '../apps/backend/dist/phase2/crossex-depth-gate.js';
import { NativeDualMarketAdapter } from '../apps/backend/dist/phase2/native-market-adapter.js';

const [eventsPath, manifestPath] = process.argv.slice(2);
if (!eventsPath || !manifestPath) {
  throw new Error('Usage: node scripts/audit-crossex-depth-short.mjs <events.ndjson> <manifest.json>');
}

const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const startedAt = Date.parse(manifest.startedAtIso);
const endedAt = Date.parse(manifest.endedAtIso);
const gate = new CrossExDepthGate();
const native = new NativeDualMarketAdapter();
const hash = createHash('sha256');
const input = createReadStream(eventsPath);
input.on('data', (chunk) => hash.update(chunk));
const lines = createInterface({ input, crlfDelay: Infinity });
const receipts = [];
const snapshots = {};
const gaps = [];
let lastTime = startedAt;
let lastSeq = 0;
let eventCount = 0;
let overlapMs = 0;
let fx = null;
let before = null;
let interrupted = null;
let recovered = null;
let lastValid = null;

function accrue(until) {
  if (until <= lastTime) return;
  const state = gate.evaluate(lastTime);
  if (state.allowNewRisk) {
    const firstInvalidMs = Math.min(...state.legs.map((leg) => leg.validUntil)) + 1;
    overlapMs += Math.min(firstInvalidMs, until) - lastTime;
    lastTime = Math.min(firstInvalidMs, until);
  }
  if (lastTime < until) {
    const reasons = gate.evaluate(lastTime).legs.flatMap(({ symbol, reason }) =>
      reason ? [`${symbol}:${reason}`] : []);
    const previous = gaps.at(-1);
    if (previous?.endMs === lastTime && previous.reasons.join('|') === reasons.join('|')) {
      previous.endMs = until;
    } else {
      gaps.push({ startMs: lastTime, endMs: until, reasons });
    }
  }
  lastTime = until;
}

function point(event) {
  const report = gate.evaluate(event.recvTs);
  const nativeReport = native.evaluateHealth(event.recvTs);
  const reference = (view) => view && ({
    bestBid: view.bestBid, bestAsk: view.bestAsk,
    recvAgeMs: event.recvTs - view.recvTs, sourceAgeMs: event.recvTs - view.sourceTs,
  });
  return {
    utc: new Date(event.recvTs).toISOString(),
    recvSeq: event.recvSeq,
    ...report,
    nativeReferences: { binance: reference(nativeReport.bnView), hyperliquid: reference(nativeReport.hlView) },
    fx: fx && { rate: fx.rate, source: fx.source, ageMs: event.recvTs - fx.recvTs },
  };
}

function updateNative(event) {
  if (event.type === 'conn_event' && event.venue !== 'CROSSEX') {
    const machine = event.venue === 'BINANCE' ? native.bnMachine : native.hlMachine;
    if (event.status === 'open') machine.onConnectionOpen(event.connGen);
    else if (event.status === 'close' || event.status === 'injected_disconnect') {
      machine.onConnectionDisconnect(event.connGen);
    }
  } else if (event.type === 'bn_depth_snapshot') {
    native.bnMachine.onRestSnapshot({ ...event, fetchedAtMs: event.recvTs });
  } else if (event.type === 'bn_depth_delta') {
    if (native.bnMachine.onDepthDelta(event).kind === 'sequence_gap') native.onBinanceGapDetected();
  } else if (event.type === 'hl_l2book') {
    native.hlMachine.onSnapshot(event);
  } else if (event.type === 'fx_rate') {
    fx = event;
    native.onFxRate(event.rate, event.recvTs, event.source);
  }
}

for await (const line of lines) {
  if (!line) continue;
  const event = JSON.parse(line);
  if (event.recvTs < lastTime || event.recvTs > endedAt || event.recvSeq <= lastSeq) {
    throw new Error('Short capture events are out of manifest time or receive sequence');
  }
  accrue(event.recvTs);
  lastSeq = event.recvSeq;
  eventCount += 1;
  const isInjection = event.type === 'conn_event'
    && event.venue === 'CROSSEX' && event.status === 'injected_disconnect';
  if (isInjection && !interrupted) before = lastValid;
  gate.processEvent(event);
  updateNative(event);
  if (event.type === 'cx_depth_subscription') receipts.push(event);
  if (event.type === 'cx_raw' && event.channel === 'order_book_20') {
    const key = `${event.connGen}:${event.symbol}`;
    const counters = snapshots[key] ??= { frames: 0, full20BothSides: 0 };
    counters.frames += 1;
    if (event.payload.a?.length === 20 && event.payload.b?.length === 20) counters.full20BothSides += 1;
    if (!interrupted && gate.evaluate(event.recvTs).allowNewRisk) lastValid = point(event);
    if (interrupted && !recovered && event.connGen > interrupted.connGen
      && gate.evaluate(event.recvTs).allowNewRisk) recovered = point(event);
  }
  if (isInjection && !interrupted) interrupted = point(event);
}
accrue(endedAt);
if (eventCount !== manifest.totalEvents) throw new Error('Manifest event count does not match capture');
console.log(JSON.stringify({
  captureStatus: before && interrupted && !interrupted.allowNewRisk && recovered ? 'DEPTH_RECOVERED' : 'EVIDENCE_INCOMPLETE',
  sha256: hash.digest('hex'),
  eventCount,
  startedAt: manifest.startedAtIso,
  endedAt: manifest.endedAtIso,
  durationMs: endedAt - startedAt,
  overlapMs,
  overlapRatio: overlapMs / (endedAt - startedAt),
  recoveryMs: recovered && interrupted ? Date.parse(recovered.utc) - Date.parse(interrupted.utc) : null,
  receipts,
  snapshots,
  gaps: gaps.map(({ startMs, endMs, reasons }) => ({
    fromUtc: new Date(startMs).toISOString(), toUtc: new Date(endMs).toISOString(), durationMs: endMs - startMs, reasons,
  })),
  evidence: { before, interrupted, recovered },
}, null, 2));
