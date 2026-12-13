import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { EthReplay } from './eth-replay.mjs';

const windows = {
  '20261201': ['24h', '2026-12-01T05:05:00Z', 'b3931e257d49b328fe3996104c853a761a81ab9e33137b391c5b258a8dd3a8cd'],
  '20261204': ['independent', '2026-12-04T06:43:00Z', 'b3e54ea45c0f7d7ae8c978e246b5eac0056010908dbbbe92921ff8ac1c6c26d7'],
};
const [, , key, output = 'docs/eth-replay-' + key] = process.argv;
if (!Object.hasOwn(windows, key)) throw new Error('Specify 20261201 or 20261204');
const [name, utc, expected] = windows[key];
const dir = '.local-data/phase1/eth-crossex-shadow-' + name + '-' + key;
const hashFile = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const fees = hashFile(join(dir, 'fee-snapshot.json'));
if (fees !== 'f502799dde5400430811fe283f9b2c21cf482f221d98cb7ccd8e9220cd91b9bb') throw new Error('Fees changed');
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')));
const start = Date.parse(utc);
const end = start + 86400000;
const replay = new EthReplay(start, end);
const stream = createReadStream(join(dir, 'events.ndjson'));
const hash = createHash('sha256');
stream.on('data', bytes => hash.update(bytes));
let count = 0;
let used = 0;
let buffer = [];
function flush(before) {
  buffer.sort((a, b) => a.recvTs - b.recvTs || a.recvSeq - b.recvSeq);
  let i = 0;
  while (i < buffer.length && buffer[i].recvTs < before) replay.apply(buffer[i++]);
  buffer = buffer.slice(i);
}
for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
  count++;
  if (line.startsWith('{"type":"cx_raw"')) {
    if (!(line.includes('"channel":"ticker"') || line.includes('"channel":"order_book_20"'))
      || !replay.market.symbols.some(s => line.includes('"symbol":"' + s + '"'))) continue;
  } else if (!/^\{"type":"(fx_rate|funding_settled|conn_event)"/.test(line)) continue;
  const e = JSON.parse(line);
  if (e.type === 'conn_event' && e.venue !== 'CROSSEX') continue;
  if (e.recvTs < start || e.recvTs >= end) continue;
  buffer.push(e);
  if (++used % 4096 === 0) flush(e.recvTs - 10000);
}
flush(Infinity);
const events = hash.digest('hex');
if (events !== expected || count !== manifest.totalEvents) throw new Error('Unexpected recording ' + events);
const results = replay.finish();
const ledger = results.flatMap(r => r.rows).map(row => JSON.stringify(row) + '\n').join('');
const code = Object.fromEntries(['scripts/replay-eth-pair.mjs', 'scripts/eth-pair.mjs', 'scripts/eth-replay.mjs',
  'apps/backend/dist/phase1/orderbook-state.js', 'apps/backend/dist/phase1/replay.js'].map(f => [f, hashFile(f)]));
const report = { utc, endExclusive: new Date(end).toISOString(), count, used, events, fees, code,
  ledger: createHash('sha256').update(ledger).digest('hex'), settlements: replay.settlements.size,
  liveBudget: 0, accountNet: null, scenarios: results.map(r => r.summary) };
mkdirSync(output, { recursive: true });
writeFileSync(join(output, 'trades.ndjson'), ledger);
writeFileSync(join(output, 'summary.json'), JSON.stringify(report, null, 2) + '\n');
console.log(key, count, used, results.map(r => [r.summary.id, r.summary.closed, r.summary.full]));
