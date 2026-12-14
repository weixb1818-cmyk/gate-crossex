// Only public market streams. Local receipt order is the replay order.
import WebSocket from 'ws';
import { createWriteStream, mkdirSync, statfsSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';

const [, , dir, utc, seconds] = process.argv;
const start = Date.parse(utc), duration = Number(seconds)*1000, end = start + duration;
if (!dir || !Number.isSafeInteger(start) || start < Date.now() - 1000 || !Number.isSafeInteger(duration)
    || duration < 5000 || duration > 21600000) throw new Error('Usage: DIR FUTURE_ISO SECONDS (5..21600)');
mkdirSync(dir);
const assets = (process.argv[5] ?? 'HYPE,SUI,PUMP,ENA,WLD,ZEC,ETH,SOL').split(',');
if (new Set(assets).size!==assets.length || assets.length>12 || assets.some(a=>!/^[A-Z0-9]{1,18}$/.test(a))) {
  throw new Error('Invalid asset list');
}
const get = async (url, data) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent':'Gatex/1.0',
    'Content-Type':'application/json' }, ...(data ? { method:'POST', body: JSON.stringify(data) } : {}) });
  if (!r.ok) throw new Error(url + ' ' + r.status);
  return r.json();
};
const [li, gr, ex, cx, bn] = await Promise.all([
  get('https://mainnet.zklighter.elliot.ai/api/v1/orderBooks'),
  get('https://market-data.grvt.io/full/v1/instruments', {kind:['PERPETUAL'],is_active:true,limit:500}),
  get('https://api.starknet.extended.exchange/api/v1/info/markets'),
  get('https://api.gateio.ws/api/v4/crossex/rule/symbols'),
  get('https://fapi.binance.com/fapi/v1/exchangeInfo'),
]);
const rules = {};
for (const a of assets) {
  const l = li.order_books.find(r => r.symbol===a && r.status==='active' && r.market_type==='perp');
  const g = gr.result.find(r => r.instrument===a+'_USDT_Perp' && r.status==='ACTIVE' && r.venues.includes('ORDERBOOK'));
  const e = ex.data.find(r => r.name===a+'-USD' && r.active && r.isRfq===false && r.type==='PERPETUAL');
  const c = cx.find(r => r.symbol==='ASTER_FUTURE_'+a+'_USDT' && r.state==='live');
  const b = bn.symbols.find(r => r.symbol===a+'USDT' && r.status==='TRADING' && r.contractType==='PERPETUAL');
  if (!l || (!g && !e && !c) || Number(l.multiplier)!==1 || +l.taker_fee!==0) throw new Error('catalog '+a);
  const lot = b?.filters.find(f=>f.filterType==='LOT_SIZE');
  rules[a] = {
    L: { id:l.market_id, step:10**(-l.supported_size_decimals), min:+l.min_base_amount, usd:+l.min_quote_amount },
    G: g && { step:+g.min_size, min:+g.min_size, usd:+g.min_notional, fundingHours:g.funding_interval_hours },
    E: e && { step:+e.tradingConfig.minOrderSizeChange, min:+e.tradingConfig.minOrderSize, usd:0 },
    A: c && { step:+c.lot_size, min:+c.min_size, usd:+c.min_notional },
    B: b && { step:+lot.stepSize, min:+lot.minQty, usd:+b.filters.find(f=>f.filterType==='MIN_NOTIONAL').notional },
  };
}
const digest=createHash('sha256');
const output=dir+'/events.ndjson.gz';
const zip=createGzip({level:3});
const file=pipeline(zip,createWriteStream(output,{flags:'wx'}));
const counts={}, issues={}, first={}, timers=[], sockets=new Set();
let done=false, number=0, checkpoint=0, paused=false;
const free=()=>{const s=statfsSync(dir);return s.bavail*s.bsize;};
function emit(...fields) {
  const t=Date.now();
  if (t<start || t>=end || done) return;
  const line=JSON.stringify([t,++number,...fields])+'\n';
  digest.update(line);
  if (!zip.write(line) && zip.writableLength>16777216) finish('backpressure');
}
function issue(key, message) {
  const msg=String(message).slice(0,130);
  issues[key]=(issues[key]??0)+1;
  if(issues[key]<5) console.error(new Date().toISOString(),key,msg);
  emit('!',key,msg);
}
function book(v,a,source,bids,asks) {
  if (!rules[a] || !Number.isSafeInteger(source)) throw new Error('bad book header');
  const key=v+a;
  counts[key]=(counts[key]??0)+1;
  const side=levels=>levels.slice(0,10).map(([p,q])=>[+p,+q]);
  const b=side(bids), s=side(asks);
  if (!b.length || !s.length || b[0][0]>=s[0][0]) {emit('-',v,a);return;}
  first[key]??=Date.now();
  emit(v,a,source,b,s);
}
function delta() {
  const bids=new Map(), asks=new Map();
  let seq;
  function side(map,levels,buy) {
    for (const x of levels) {
      const p=Number(x.price??x.p), q=Number(x.size??x.c??x.q);
      if (!Number.isFinite(p+q) || p<=0 || q<0) throw new Error('level');
      if(q===0) map.delete(p);
      else map.set(p,q);
    }
    return Array.from(map.keys()).sort((a,b)=>buy?b-a:a-b).slice(0,10).map(p=>[p,map.get(p)]);
  }
  return (fresh,prev,next,b,a) => {
    if (!Number.isSafeInteger(next) || (!fresh && (seq===undefined || prev!==seq))) throw new Error('sequence gap');
    if(fresh){bids.clear();asks.clear();}
    seq=next;
    return [side(bids,b,true),side(asks,a,false)];
  };
}
function channel(v,names,url,setup) {
  if (!names.length) return;
  const key=v+(names.length===1?names[0]:'');
  let wait=1000;
  function connect() {
    if(done) return;
    const sock=new WebSocket(url,{handshakeTimeout:10000,headers:{'User-Agent':'Gatex/1.0'}});
    sockets.add(sock);
    let live=true,last=Date.now(),handle;
    const send=m=>sock.send(JSON.stringify(m));
    const invalidate=()=>{
      if(live) for(const a of names) emit('-',v,a);
      live=false;
    };
    const timer=setInterval(()=>{
      if(Date.now()-last>40000) sock.terminate();
      else if(sock.readyState===WebSocket.OPEN) sock.ping();
    },15000);
    sock.on('open',()=>{handle=setup(send);});
    sock.on('message',data=>{
      if(!live||done) return;
      try {
        const m=JSON.parse(data);
        if(m.error) throw new Error(JSON.stringify(m.error));
        if(m.type==='ping') send({type:'pong'});
        else handle(m);
        last=Date.now(); wait=1000;
      } catch(e) {issue(key,e.message);invalidate();sock.terminate();}
    });
    sock.on('error',e=>{issue(key,e.message);invalidate();sock.terminate();});
    sock.on('close',()=>{
      invalidate();clearInterval(timer);sockets.delete(sock);
      if(!done) {issue(key,'closed');setTimeout(connect,wait).unref();wait=Math.min(wait*2,30000);}
    });
  }
  connect();
}
async function fx() {
  try {
    const [r]=await get('https://api.gateio.ws/api/v4/spot/tickers?currency_pair=USDC_USDT');
    if(!(+r.highest_bid>0 && +r.lowest_ask>=+r.highest_bid)) throw new Error('FX');
    emit('FX',+r.highest_bid,+r.lowest_ask);
    counts.FX=(counts.FX??0)+1;
  } catch(e){issue('FX',e.message);emit('FX',0,0);}
}
function report(status) {
  const r={status,at:Date.now(),start,end,number,counts,first,issues,bytes:statSync(output).size,free:free()};
  appendFileSync(dir+'/health.ndjson',JSON.stringify(r)+'\n');
  console.log(status,new Date().toISOString(),number,Object.keys(first).length,r.bytes,r.free);
  return r;
}
async function finish(status) {
  if(done) return;
  done=true;
  for(const t of timers) clearInterval(t);
  for(const s of sockets) s.terminate();
  zip.end();await file;
  const meta=report(status);
  writeFileSync(dir+'/receipt.json',JSON.stringify({...meta,sha256:digest.digest('hex')},null,2)+'\n');
  if(status!=='closed')process.exitCode=2;
}
const listed=v=>assets.filter(a=>rules[a][v]);
function begin() {
  if(done)return;
  channel('L',assets,'wss://mainnet.zklighter.elliot.ai/stream?readonly=true',send=>{
    const feeds={};
    for (const a of assets) {
      const id=rules[a].L.id;
      feeds['order_book:'+id]={a,update:delta()};
      send({type:'subscribe',channel:'order_book/'+id});
    }
    return m=>{
      if(!m.order_book)return;
      const {a,update}=feeds[m.channel], x=m.order_book;
      book('L',a,Math.floor(x.last_updated_at/1000),...update(m.type==='subscribed/order_book',
        x.begin_nonce,x.nonce,x.bids,x.asks));
    };
  });
  channel('G',listed('G'),'wss://market-data.grvt.io/ws/full',send=>{
    send({jsonrpc:'2.0',method:'subscribe',params:{stream:'v1.book.s',selectors:listed('G').map(a=>a+'_USDT_Perp@500-10')},id:1});
    const side=rows=>rows.map(x=>[x.price,x.size]);
    return m=>{const f=m.feed;if(f)book('G',f.instrument.split('_')[0],Number(BigInt(f.event_time)/1000000n),side(f.bids),side(f.asks));};
  });
  for(const a of listed('E'))channel('E',[a],'wss://api.starknet.extended.exchange/stream.extended.exchange/v1/orderbooks/'+a+'-USD',()=>{
    const update=delta();
    return m=>{
      if(m.data?.m!==a+'-USD')throw new Error('wrong instrument');
      book('E',a,m.ts,...update(m.type==='SNAPSHOT',m.seq-1,m.seq,m.data.b,m.data.a));
    };
  });
  channel('A',listed('A'),'wss://api.gateio.ws/ws/crossex/public',send=>{
    send({time:Math.floor(Date.now()/1000),event:'subscribe',channel:'order_book_20',
      payload:listed('A').map(a=>'ASTER_FUTURE_'+a+'_USDT')});
    return m=>{if(m.event==='update'){const x=m.result;book('A',x.s.split('_')[2],x.ts,x.b,x.a);}};
  });
  channel('B',listed('B'),'wss://fstream.binance.com/public/stream?streams='+listed('B').map(a=>a.toLowerCase()+'usdt@depth10@100ms').join('/'),
    ()=>m=>{const x=m.data;book('B',x.s.slice(0,-4),x.T,x.b,x.a);});
  fx();
  timers.push(setInterval(fx,20000),setInterval(()=>{
    const now=Date.now();
    if(now>=end)return;
    if(now-start>600000 && !paused) {
      paused=true;
      const size=statSync(output).size;
      if(free()-size*(end-now)/(now-start)<5*2**30) return finish('projected_space');
    }
    if(free()<5*2**30) return finish('space');
    if(now-start>=checkpoint){report('running');checkpoint+=60000;}
  },1000));
}
writeFileSync(dir+'/meta.json',JSON.stringify({start,end,rules,free:free()},null,2)+'\n');
process.on('SIGTERM',()=>finish('stopped'));
process.on('SIGINT',()=>finish('stopped'));
timers.push(setTimeout(begin,Math.max(0,start-Date.now())),setTimeout(()=>finish('closed'),end-Date.now()));
