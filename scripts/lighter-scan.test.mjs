import test from 'node:test';
import assert from 'node:assert/strict';
import { Samples, unit, walk, spreads, usable } from './lighter-scan.mjs';

const pair={step:.01,min:.01,usd:5};
function sample(other=102) {
  const s=new Samples({rules:{X:{L:pair,A:pair}}});
  s.event([1,1,'FX',1,1]);
  s.event([2,2,'L','X',2,[[99.99,10]],[[100,10]]]);
  s.event([3,3,'A','X',3,[[other,10]],[[other+.01,10]]]);
  return s;
}
test('lot intersection and incomplete book',()=>{
  assert.equal(unit(.03,.05),.15);
  assert.equal(unit(.0001,.001),.001);
  assert.equal(walk([[10,.5],[12,.5]],1),11);
  assert.equal(walk([[10,.1]],.1001),null);
});
test('arrival boundaries exclude same-timestamp, stale or future quotes',()=>{
  const b={ok:true,source:1,receive:2};
  assert.equal(usable(b,2),false);
  assert.equal(usable(b,2001),true);
  assert.equal(usable(b,2002),false);
  assert.equal(usable({...b,source:20},19),false);
});
test('FX repricing cannot create a stand-alone signal',()=>{
  const edge=spreads([100,101],[100,101],{bid:1.02,ask:1.03},'G');
  assert.ok(edge.every(x=>x<0));
});
test('a persistent differential is one episode and not a round trip',()=>{
  const s=sample();
  for(let t=100;t<=2000;t+=100)s.sample(t);
  const row=s.result().rows[1];
  assert.equal(row.baseline.episodes,1);
  assert.equal(row.stress.episodes,1);
  assert.equal(row.stress.persisted,1);
  assert.equal(row.arrival800Pct,100);
  assert.equal(row.stress.bestStart.side,0);
});
test('opposite-direction spread cannot sustain an earlier trigger',()=>{
  const s=sample();
  s.sample(100);
  s.event([160,4,'A','X',159,[[90,10]],[[91,10]]]);
  for(let t=200;t<=900;t+=100)s.sample(t);
  const r=s.result().rows[1];
  assert.equal(r.stress.persisted,0);
  assert.ok(r.peakShortLBp>0);
});
test('a generation reset invalidates an in-flight signal even with a fresh replacement',()=>{
  const s=sample();
  s.sample(100);
  s.event([120,4,'-','L','X']);
  s.event([130,5,'L','X',129,[[99.99,10]],[[100,10]]]);
  for(let t=200;t<=900;t+=100)s.sample(t);
  const r=s.result().rows[1];
  assert.equal(r.stress.persisted,0);
  assert.equal(r.stress.missingAtArrival,1);
  assert.equal(r.arrival800Pct,0);
});
test('a thin reverse book or invalid FX disqualifies the pair',()=>{
  const s=sample();
  s.event([20,4,'A','X',20,[[102,20]],[[103,.01]]]);
  s.sample(100);
  s.event([150,5,'FX',0,0]);
  s.sample(200);
  const r=s.result().rows[1];
  assert.equal(r.coveragePct,0);
  assert.equal(r.invalid.capacity,1);
  assert.equal(r.invalid.fx,1);
});
test('open at the last grid point remains in flight',()=>{
  const s=sample();
  s.sample(100);
  assert.equal(s.result().rows[0].stress.inFlight,1);
});
