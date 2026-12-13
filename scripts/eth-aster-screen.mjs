import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { Decimal } from 'decimal.js';
import { PairMarket, ASTER, pricePair, decide, hasSize } from './eth-pair.mjs';
import { publicFeed, rules, historical } from './eth-feed.mjs';

const market = new PairMarket(ASTER);
const dir = '.local-data/eth-aster-screen';
const duration = 300000;
const audit = process.argv[2] === 'audit';
mkdirSync(dir, { recursive: true });
let metadata, fd;
if (audit) {
  const { readFileSync } = await import('node:fs');
  metadata = JSON.parse(readFileSync(dir + '/window.json'));
} else {
  const catalog = await rules(market.symbols);
  for (const r of catalog) {
    const qty = new Decimal(market.qty);
    if (qty.lt(r.min_size) || !qty.mod(r.lot_size).eq(0) || qty.gt(r.max_limit_size)) throw new Error('size');
  }
  fd = openSync(dir + '/raw.ndjson', 'wx');
  metadata = { catalog, start: Date.now(), duration };
  writeFileSync(dir + '/window.json', JSON.stringify(metadata));
}
const { start, catalog } = metadata;
const end = start + duration;
const hash = createHash('sha256');
const stats = { ...metadata, utc: new Date(start).toISOString(), endUtc: new Date(end).toISOString(),
  qty: market.qty, takerBps: 5, frames: {}, validMs: 0, bothWaysMs: 0, maxGrossBps: [null, null],
  bestQuotes: [null, null], minNotional: [null, null], maxSourceAgeMs: {}, entryEvents: [0, 0], rejects: {} };
let prev = start;
let validUntil = start;
let bothUntil = start;
function accrue(ts) {
  stats.validMs += Math.max(0, Math.min(ts, validUntil) - prev);
  stats.bothWaysMs += Math.max(0, Math.min(ts, bothUntil) - prev);
  prev = ts;
}
function consume(event) {
  const line = JSON.stringify(event) + '\n';
  hash.update(line);
  if (!audit) writeSync(fd, line);
  if (event.type === 'clock') return;
  const t = event.recvTs;
  accrue(t);
  market.apply(event);
  const key = event.symbol ? event.symbol + '/' + event.channel : event.status;
  stats.frames[key] = (stats.frames[key] ?? 0) + 1;
  if (event.payload) stats.maxSourceAgeMs[key] = Math.max(stats.maxSourceAgeMs[key] ?? 0, t - event.payload.ts);
  const snapshot = market.snapshot(t, 15000);
  const directions = [0, 1].filter(i => hasSize(snapshot, i));
  validUntil = directions.length ? snapshot.until : t;
  bothUntil = directions.length === 2 ? snapshot.until : t;
  for (const i of directions) {
    const q = pricePair(snapshot, i, 0, false, true);
    const gross = new Decimal(q.sell.usdt).div(q.buy.usdt).minus(1).mul(10000);
    if (stats.maxGrossBps[i] === null || gross.gt(stats.maxGrossBps[i])) {
      stats.maxGrossBps[i] = gross.toString();
      stats.bestQuotes[i] = q;
    }
    for (const leg of [q.buy, q.sell]) {
      const j = market.symbols.indexOf(leg.symbol);
      const amount = new Decimal(leg.limit).mul(market.qty);
      if (amount.lt(catalog[j].min_notional) || !new Decimal(leg.limit).mod(catalog[j].tick_size).eq(0)) {
        throw new Error('invalid order rule');
      }
      stats.minNotional[j] = Decimal.min(stats.minNotional[j] ?? amount, amount).toString();
    }
  }
  for (const extra of [0, 1]) {
    const reason = decide(snapshot, extra).reason;
    if (!reason) stats.entryEvents[extra]++;
    else if (!extra) stats.rejects[reason] = (stats.rejects[reason] ?? 0) + 1;
  }
}
if (audit) await historical(dir + '/raw.ndjson', consume);
else {
  await publicFeed(market.symbols, end, consume);
  closeSync(fd);
  if (Date.now() < end) throw new Error('interrupted');
}
accrue(end);
stats.sha256 = hash.digest('hex');
stats.result = stats.bothWaysMs < duration * 0.8 ? 'INCOMPLETE' : stats.entryEvents[0] ? 'REVIEW' : 'FAIL';
console.log(JSON.stringify(stats, null, 2));
