import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Shadow } from './eth-shadow.mjs';
import { fixture } from './eth-fixture.mjs';

const config = JSON.parse(readFileSync('docs/eth-framework/config.json'));
function journal(t) {
  const dir = mkdtempSync(tmpdir() + '/shadow-');
  t.after(() => rmSync(dir, { recursive: true }));
  return dir + '/journal.db';
}
async function feed(runner, events = fixture()) {
  for (const e of events) await runner.accept(e);
}
test('both native bills agree with four confirmed executions across both settlements', async t => {
  const file = journal(t);
  const runner = new Shadow(file, config);
  await feed(runner);
  const report = runner.report();
  assert.deepEqual(report.legs.map(l => [l.signedQty, l.gross, l.fees, l.friction, l.funding]), [
    ['0', '-0.005', '0.8499975', '0.1699995', '-0.085'],
    ['0', '3.1', '0.85145', '0.17029', '0.01705'],
  ]);
  assert.equal(report.simulatedNet, '0.985313');
  assert.equal(report.reservedUsdt, '0');
  assert.equal(report.accountNet, null);
  assert.deepEqual(runner.s.orders.map(o => o.request.reduce_only), ['false','false','true','true']);
  assert.ok(runner.s.orders.every(o => o.request.type === 'LIMIT' && o.request.time_in_force === 'IOC'));
  runner.close();
  assert.throws(() => new Shadow(file, config), /existing_journal/);
  const reopened = new Shadow(file, null, { inspect: true });
  assert.deepEqual(reopened.report(), report);
  assert.equal(reopened.s.plans.length, 2);
  reopened.close();
});
test('funding gap does not become zero cost', async t => {
  const runner = new Shadow(journal(t), config);
  await feed(runner, fixture().filter(e => e.type !== 'funding_settled'));
  assert.equal(runner.report().missing.length, 2);
  assert.equal(runner.report().simulatedNet, null);
  runner.close();
});
