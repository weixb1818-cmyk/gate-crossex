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

const partial = (fillQty, fillPrice) => ({ kind: 'PARTIAL_FILL_IOC', fillQty, fillPrice });
const zero = { kind: 'ZERO_FILL_IOC' };
const filled = { kind: 'FILL' };
function scenario(t, ...actions) {
  const r = new Shadow(journal(t), config);
  t.after(() => r.close());
  r.gateway.enqueueFaultScript(...actions);
  return r;
}
const throughEntry = () => fixture().slice(0, 7);
test('matched partial entry uses the actual quantity in hedge, reserve, and both exits', async t => {
  const r = scenario(t, partial('0.12', '1700'), filled);
  await feed(r, throughEntry());
  assert.equal(r.report().residualEth, '0');
  assert.equal(r.report().reservedUsdt, '90.0768');
  assert.equal(r.s.orders[1].request.qty, '0.12');
  await feed(r, fixture().slice(7));
  assert.deepEqual(r.s.orders.slice(-2).map(o => o.request.qty), ['0.12','0.12']);
  assert.equal(r.report().reservedUsdt, '0');
  assert.equal(r.report().simulatedNet, '0.23647512');
});
test('ambiguous submit is queried by client id without resubmit, duplicate fill is idempotent', async t => {
  const r = scenario(t, { kind: 'AMBIGUOUS_SUBMIT_THEN_FILLED' });
  await feed(r);
  const order = r.s.orders[0];
  assert.equal(order.lookup, order.request.text);
  assert.ok(order.ambiguous);
  assert.equal(r.gateway.submittedRequests.length, 4);
  assert.equal(r.record(r.gateway.trades[0], order), false);
  assert.equal(r.report().simulatedNet, '0.985313');
});
test('cancel and query capture a fill delivered on cancellation', async t => {
  const r = scenario(t, { kind: 'RESTING_POC', lateFillOnCancelQty: '0.12', lateFillPrice: '1700' });
  await feed(r, throughEntry());
  assert.ok(r.s.orders[0].cancelled);
  assert.equal(r.s.orders[1].request.qty, '0.12');
  assert.equal(r.report().residualEth, '0');
  assert.deepEqual(await r.gateway.queryOpenOrders(), []);
});
test('partial hedge repairs only excess, exit does not reverse the paired position', async t => {
  const r = scenario(t, filled, partial('0.38','1706'), filled);
  await feed(r);
  assert.equal(r.report().repairedEth, '0.12');
  assert.equal(r.s.orders[2].request.reduce_only, 'true');
  assert.equal(r.s.orders[3].request.qty, '0.38');
  assert.equal(r.report().reservedUsdt, '0');
  assert.deepEqual(await r.gateway.queryPositions(), []);
});
test('partial exit hedge repairs remaining long using reduce-only', async t => {
  const r = scenario(t, filled, filled, filled, partial('0.38','1699.99'), filled);
  await feed(r);
  assert.equal(r.report().repairedEth, '0.12');
  assert.equal(r.s.orders[4].request.reduce_only, 'true');
  assert.equal(r.report().residualEth, '0');
  assert.deepEqual(await r.gateway.queryPositions(), []);
});
for (const failed of [false, true]) {
  test('disconnect after actual partial fill, repair ' + (failed ? 'blocked' : 'confirmed'), async t => {
    const r = scenario(t, partial('0.12','1700'), failed ? zero : filled);
    const create = r.gateway.createOrder.bind(r.gateway);
    r.gateway.createOrder = async (...args) => {
      if (r.gateway.submittedRequests.length) r.s.at += 37;
      const ack = await create(...args);
      r.planner.market.apply({ type: 'conn_event', venue: 'CROSSEX', status: 'close', connGen: 1 });
      return ack;
    };
    await feed(r, throughEntry());
    const report = r.report();
    assert.equal(r.s.orders[1].request.reduce_only, 'true');
    assert.equal(r.s.orders[1].request.qty, '0.12');
    assert.equal(report.intervals[0].notionalUsdt, '204');
    assert.equal(report.intervals[0].durationMs, failed ? null : 37);
    assert.equal(report.intervention, failed);
    assert.equal(report.residualEth, failed ? '0.12' : '0');
    assert.equal(report.repairedEth, failed ? '0' : '0.12');
    assert.equal(report.reservedUsdt, failed ? '375.32' : '0');
    if (failed) {
      assert.equal(report.lock, 'repair_incomplete');
      const fresh = fixture().slice(0, 6).map(e => ({ ...e, connGen: 2, recvTs: r.s.at + 5 }));
      await feed(r, fresh);
      assert.equal(r.gateway.submittedRequests.length, 2);
      assert.equal(r.report().simulatedNet, null);
    }
  });
}
test('unknown submit remains locked on restart, no automatic retry or margin release', async t => {
  const file = journal(t);
  const r = new Shadow(file, config);
  r.gateway.enqueueFaultScript({ kind: 'AMBIGUOUS_SUBMIT_THEN_FILLED' });
  r.gateway.queryOrder = async () => { throw new Error('query_timeout'); };
  await assert.rejects(feed(r, throughEntry()), /query_timeout/);
  assert.equal(r.s.orders.length, 1);
  assert.equal(r.s.lock, 'query_timeout');
  r.close();
  const next = new Shadow(file, null, { inspect: true });
  assert.equal(next.report().lock, 'restart_pending_reconcile');
  assert.equal(next.report().reservedUsdt, '375.32');
  assert.equal(next.report().simulatedNet, null);
  assert.equal(next.report().residualEth, null);
  assert.equal(next.s.orders[0].state, 'SUBMITTING');
  await assert.rejects(next.accept(fixture()[0]), /inspection_only/);
  assert.equal(next.gateway.submittedRequests.length, 0);
  next.close();
});
test('first IOC zero fill releases reservation without hedge', async t => {
  const r = scenario(t, zero);
  await feed(r, throughEntry());
  assert.equal(r.report().reservedUsdt, '0');
  assert.equal(r.report().orderCount, 1);
  assert.equal(r.report().fillCount, 0);
});
test('gateway position mismatch freezes new submissions', async t => {
  const r = scenario(t);
  r.gateway.queryPositions = async () => [];
  await assert.rejects(feed(r, throughEntry()), /position_mismatch/);
  assert.equal(r.s.lock, 'position_mismatch');
  assert.equal(r.report().intervention, true);
  assert.equal(r.s.orders.length, 1);
});
