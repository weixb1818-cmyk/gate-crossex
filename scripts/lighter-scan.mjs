// Causal 100 ms samples. All timestamps are milliseconds; inputs on the boundary arrive after the sample.
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip, constants } from 'node:zlib';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const fees = { G: 4.5, A: 5, E: 3.5 };
const clean = x => Number.isFinite(x) ? +x.toFixed(5) : null;
const gcd = (x,y) => y ? gcd(y,x%y) : x;
export function unit(x,y) {
  const a=Math.round(x*1e8), b=Math.round(y*1e8);
  if (!(a>0 && b>0)) throw new Error('step');
  return a/gcd(a,b)*b/1e8;
}

function validSide(side,sign) {
  if(!side.length)return false;
  for(let i=0;i<side.length;i++) {
    const [p,q]=side[i];
    if(!(p>0 && q>0 && Number.isFinite(p+q)) || (i && (p-side[i-1][0])*sign<=0))return false;
  }
  return true;
}
export function usable(b,t) {
  return b && b.ok && b.receive<t && b.source<=t && t-Math.min(b.receive,b.source)<=2000;
}
export function walk(side,q) {
  let cost=0, left=q;
  for(const [p,size] of side) {
    const take=Math.min(size,left);
    cost+=take*p;
    left-=take;
    if(left<=1e-10) return cost/q;
  }
  return null;
}
function quotes(b,qty,rule) {
  if(qty<rule.min)return null;
  const bid=walk(b.bid,qty), ask=walk(b.ask,qty);
  return bid && ask && bid*qty>=rule.usd ? [bid,ask] : null;
}

// Keep the worse of the native differential and USDC/USDT conversion sensitivity.
// A perpetual's notional is not exchanged in full. This is a screen, not settlement PnL.
export function spreads(l,o,fx,venue) {
  const ob=venue==='E'?o[0]*fx.bid:o[0], oa=venue==='E'?o[1]*fx.ask:o[1];
  return [
    10000*(Math.min(o[0]/l[1],ob/(l[1]*fx.ask))-1),
    10000*(Math.min(l[0]/o[1],l[0]*fx.bid/oa)-1),
  ];
}

function newSignal() {
  return { on:false, count:0, survived:0, missing:0, best:-Infinity, peak:null };
}
function beginSignal(s,gross,t,qty,l,o,fx,delay,side) {
  s.on=true;
  s.count++;
  s.pending={at:t,qty,lg:l.gen,og:o.gen,arrival:t+delay,side,continuous:true};
  if(gross>s.best) {
    s.best=gross;
    s.peak={at:t,qty,bookSeq:[l.seq,o.seq],fxSeq:fx.seq,side};
  }
}
function observe(s,spread,barrier,t,qty,l,o,fx,row,delay) {
  const p=s.pending;
  if(p) {
    const continuous=spread && p.lg===l.gen && p.og===o.gen;
    if(!continuous) p.continuous=false;
    else if(qty!==p.qty) {
      const a=quotes(l,p.qty,row.lr), b=quotes(o,p.qty,row.or);
      if(!a||!b||spreads(a,b,fx,row.venue)[p.side]<=barrier) p.continuous=false;
    } else if(spread[p.side]<=barrier)p.continuous=false;
    if(t===p.arrival) {
      if(p.continuous)s.survived++;
      if(!continuous)s.missing++;
      s.pending=null;
    }
  }
  if(!spread)return; // a data outage is not evidence that a signal has rearmed
  const side=spread[0]>spread[1]?0:1;
  if(spread[side]<=barrier) s.on=false;
  else if(!s.on && !s.pending) beginSignal(s,spread[side],t,qty,l,o,fx,delay,side);
}

export class Samples {
  constructor(meta) {
    this.assets=Object.keys(meta.rules);
    this.books={};
    this.gens={};
    this.fx=null;
    this.rows=[];
    this.total=0;
    for (const [base,rules] of Object.entries(meta.rules)) {
      for(const venue of Object.keys(fees)) {
        if(!rules[venue])continue;
        for(const usd of [50,100,250]) {
          this.rows.push({base,venue,usd,lr:rules.L,or:rules[venue],step:unit(rules.L.step,rules[venue].step),
            fee:fees[venue]*2,valid:0,missingL:0,missingO:0,missingFx:0,shallow:0,
            max:[-Infinity,-Infinity],best:[null,null],cost:[],mid:[],pending:Array(8),arrived:0,tries:0,lagMoves:[],maxAdverse:0,trough:Infinity,baseCase:newSignal(),stress:newSignal()});
        }
      }
    }
    this.anchors=Object.fromEntries(this.assets.map(a=>[a,{fresh:0,ref:0,deviation:[]}]));
  }

  event([receive,seq,v,a,ts,bid,ask]) {
    if(v==='!')return;
    if(v==='FX') {
      this.fx=a>0 && ts>=a ? {bid:a,ask:ts,receive,seq}:null;
      return;
    }
    if(v==='-') {
      const key=a+ts;
      this.books[key]=null;
      this.gens[key]=(this.gens[key]??0)+1;
      return;
    }
    const key=v+a;
    const ok=Number.isSafeInteger(ts) && validSide(bid,-1) && validSide(ask,1) && bid[0][0]<ask[0][0];
    this.books[key]={source:ts,receive,seq,bid,ask,ok,gen:this.gens[key]??0};
  }

  sample(t) {
    this.total++;
    const fx=this.fx && t-this.fx.receive<=60000 ? this.fx : null;
    for(const a of this.assets) {
      const b=this.books['B'+a],l=this.books['L'+a],counter=this.anchors[a];
      if(!usable(l,t))continue;
      counter.fresh++;
      if(!fx || !usable(b,t))continue;
      counter.ref++;
      counter.deviation.push(10000*((l.bid[0][0]+l.ask[0][0])*(fx.bid+fx.ask)/2/(b.bid[0][0]+b.ask[0][0])-1));
    }
    for (const r of this.rows) {
      const l=this.books['L'+r.base],o=this.books[r.venue+r.base];
      const slot=(this.total-1)%8;
      const past=r.pending[slot];
      if(past) {
        r.tries++;
        if(fx && usable(l,t) && usable(o,t) && l.gen===past.lg && o.gen===past.og) {
          const left=quotes(l,past.qty,r.lr), right=quotes(o,past.qty,r.or);
          if(left && right) {
            r.arrived++;
            // Adverse move for short other / long L: basis other minus L widens.
            r.lagMoves.push(10000*(left[1]/past.ask-1));
          }
        }
        r.pending[slot]=null;
      }
      let edge=null,qty=0;
      if(!usable(l,t))r.missingL++;
      else if(!usable(o,t))r.missingO++;
      else if(!fx)r.missingFx++;
      else {
        const mid=(l.bid[0][0]+l.ask[0][0])/2;
        qty=+((Math.floor(r.usd/(mid*fx.ask*r.step))*r.step).toFixed(8));
        const left=quotes(l,qty,r.lr), right=quotes(o,qty,r.or);
        if(!left||!right)r.shallow++;
        else {
          r.valid++;
          edge=spreads(left,right,fx,r.venue);
          for(const side of [0,1]) if(edge[side]>r.max[side]) {
            r.max[side]=edge[side];
            r.best[side]={at:t,qty,bookSeq:[l.seq,o.seq],fxSeq:fx.seq,left,right};
          }
          // Top-ten book walk includes the bid-ask spread on entry and immediate equal-size exit.
          r.cost.push(10000*((left[1]-left[0])/mid + (right[1]-right[0])*2/(right[1]+right[0])));
          const basis=10000*((right[1]+right[0])/(left[1]+left[0])-1);
          r.mid.push(basis);
          r.trough=Math.min(r.trough,basis);
          r.maxAdverse=Math.max(r.maxAdverse,basis-r.trough);
          r.pending[slot]={qty,lg:l.gen,og:o.gen,ask:left[1]};
        }
      }
      observe(r.baseCase,edge,r.fee+1,t,qty,l,o,fx,r,400);
      observe(r.stress,edge,r.fee+5,t,qty,l,o,fx,r,800);
    }
  }
  result() {
    const pct=n=>clean(100*n/this.total);
    const stats=s=>({episodes:s.count,persisted:s.survived,missingAtArrival:s.missing,
      inFlight:s.pending?1:0,bestStart:s.peak});
    const anchors={};
    for(const [a,r] of Object.entries(this.anchors)) {
      anchors[a]={freshPct:pct(r.fresh),referencePct:pct(r.ref),vsBinanceBp:distribution(r.deviation)};
    }
    return {samples:this.total,anchors,rows:this.rows.map(r=>({
      base:r.base,venue:r.venue,usd:r.usd,coveragePct:pct(r.valid),
      invalid:{anchor:r.missingL,other:r.missingO,fx:r.missingFx,capacity:r.shallow},
      feeBp:r.fee,arrival800Pct:r.tries?clean(100*r.arrived/r.tries):null,
      lagAskChangeBp:distribution(r.lagMoves),maxAdverseLongLBp:r.valid?clean(r.maxAdverse):null,
      depthCostBp:distribution(r.cost),nativeBasisBp:distribution(r.mid),
      peakLongLBp:clean(r.max[0]),peakShortLBp:clean(r.max[1]),best:r.best,
      baseline:stats(r.baseCase),stress:stats(r.stress),
    }))};
  }
}
function distribution(values) {
  if(!values.length)return null;
  values.sort((a,b)=>a-b);
  const p=q=>clean(values[Math.floor((values.length-1)*q)]);
  return {p05:p(.05),p50:p(.5),p95:p(.95)};
}

export async function scan(dir,seconds) {
  const meta=JSON.parse(readFileSync(dir+'/meta.json'));
  const until=seconds?meta.start+seconds*1000:meta.end;
  if(!Number.isSafeInteger(until)||until>meta.end||until<=meta.start)throw new Error('invalid range');
  const full=until===meta.end;
  const receipt=full?JSON.parse(readFileSync(dir+'/receipt.json')):null;
  const engine=new Samples(meta), digest=createHash('sha256');
  let prev=meta.start,seq=0,next=meta.start,complete=false;
  const stream=createReadStream(dir+'/events.ndjson.gz');
  const unzip=stream.pipe(createGunzip(full?{}:{finishFlush:constants.Z_SYNC_FLUSH}));
  try {
    for await(const line of createInterface({input:unzip,crlfDelay:Infinity})) {
      const row=JSON.parse(line);
      if(row[0]>=until) {complete=true;break;}
      if(row[0]<prev || row[1]!==seq+1)throw new Error('time/sequence violation');
      digest.update(line+'\n');
      prev=row[0];seq=row[1];
      while(next<=prev){engine.sample(next);next+=100;}
      engine.event(row);
    }
  } finally {stream.destroy();unzip.destroy();}
  const hash=digest.digest('hex');
  if(full) {
    if(receipt.status!=='closed'||receipt.number!==seq||receipt.sha256!==hash)throw new Error('receipt mismatch');
  } else if(!complete)throw new Error('not enough data');
  while(next<until){engine.sample(next);next+=100;}
  return {start:meta.start,end:until,full,events:seq,sha256:hash,...engine.result()};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const [, , dir,dest,seconds]=process.argv;
  const result=await scan(dir,seconds?Number(seconds):null);
  writeFileSync(dest,JSON.stringify(result,null,2)+'\n');
  console.log(dir,result.events,result.samples,result.rows.length);
}
