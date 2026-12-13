import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { historical } from './eth-feed.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Planner } from './eth-planner.mjs';
import { fixture } from './eth-fixture.mjs';

const config = JSON.parse(readFileSync('docs/eth-framework/config.json'));
function replay(events, options = config) {
  const p = new Planner(options);
  return events.map(e => p.accept(e) && p.plan());
}
test('stream and NDJSON replay produce identical rejects and protected intents', async t => {
  const stream = fixture().slice(0, 6);
  const a = replay(stream);
  const dir = mkdtempSync(tmpdir() + '/eth-');
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(dir + '/input', stream.map(e => JSON.stringify(e)).join('\n'));
  const p = new Planner(config);
  const output = [];
  await historical(dir + '/input', e => output.push(p.accept(e) && p.plan()));
  assert.deepEqual(a, output);
  assert.equal(a[0].reason, 'invalid_fx');
  assert.equal(a[4].reason, 'missing_quote');
  assert.deepEqual(a[5].requests.map(r => [r.price, r.qty, r.side, r.time_in_force, r.reduce_only]),
    [['1700', '0.5', 'BUY', 'IOC', 'false'], ['1706', '0.5', 'SELL', 'IOC', 'false']]);
  assert.equal(a[5].reservation.reservedMarginUsd, '375.32');
});
test('one nonconforming leg blocks both requests', () => {
  for (const [patch, reason] of [[{ lot_size: '0.003' }, 'quantity_step'],
    [{ min_notional: '900' }, 'min_notional'], [{ state: 'halt' }, 'contract_unavailable']]) {
    const options = structuredClone(config);
    Object.assign(options.symbols[1], patch);
    assert.equal(replay(fixture().slice(0, 6), options).at(-1).reason, reason);
  }
  assert.equal(replay(fixture().slice(0, 6), { ...config, availableMargin: '10' }).at(-1).reason,
    'INSUFFICIENT_SHARED_MARGIN');
});
test('arrival cannot chase an adverse move beyond the decision limit', () => {
  const p = new Planner(config);
  const data = fixture();
  data.slice(0, 6).forEach(e => p.accept(e));
  const plan = p.plan();
  const worse = data[2];
  worse.recvSeq = 7;
  worse.payload.ap = '1700.01';
  p.accept(worse);
  assert.equal(p.arrival(plan).reason, 'limit');
});
