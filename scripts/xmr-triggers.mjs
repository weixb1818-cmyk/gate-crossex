// Emit first observations only. The persistence label is never passed to the executor.
import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Samples } from './lighter-scan.mjs';

const catalog = 'docs/gatex-discovery/lighter/';
const meta = JSON.parse(readFileSync(catalog+'L2-meta.json'));
const receipt = JSON.parse(readFileSync(catalog+'closed/L2-receipt.json'));
const original = JSON.parse(readFileSync(catalog+'closed/L2.json'));
const expected = original.rows.find(r=>r.base==='XMR' && r.venue==='E' && r.usd===100);
const {L,E} = meta.rules.XMR;
const samples = new Samples({rules:{XMR:{L,E}}});
samples.rows = samples.rows.filter(r=>r.usd===100);
const row = samples.rows[0];
const triggers = {baseCase:[],stress:[]};
const hash = createHash('sha256');
let next=meta.start, last=next, count=0;
function tick() {
  samples.sample(next);
  for(const key of Object.keys(triggers)) {
    const entry=row[key].pending;
    if(entry?.at===next) {
      triggers[key].push([next,entry.side,entry.qty,samples.books.LXMR.seq,samples.books.EXMR.seq,samples.fx.seq]);
    }
  }
  next+=100;
}
const input=createReadStream(process.argv[2]).pipe(createGunzip());
for await(const line of createInterface({input,crlfDelay:Infinity})) {
  const e=JSON.parse(line);
  assert.ok(e[0]>=last && e[0]<meta.end && e[1]===++count);
  last=e[0];
  hash.update(line+'\n');
  while(next<=last)tick();
  if(e[2]==='FX'||e[2]==='-'||e[3]==='XMR') samples.event(e);
}
while(next<meta.end)tick();
assert.equal(receipt.status,'closed');
assert.equal(count,receipt.number);
assert.equal(hash.digest('hex'),receipt.sha256);
const result=samples.result().rows[0];
assert.deepEqual(result,expected);
assert.equal(result.stress.episodes,312);
assert.equal(result.stress.persisted,177);
console.log(JSON.stringify(triggers));
