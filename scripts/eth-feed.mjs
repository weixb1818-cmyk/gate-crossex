import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import WebSocket from 'ws';
import { HYPERLIQUID } from './eth-pair.mjs';

export async function historical(path, consume) {
  const input = createReadStream(path);
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      const e = JSON.parse(line);
      if (['cx_raw', 'fx_rate', 'conn_event', 'funding_settled', 'clock'].includes(e.type)) await consume(e);
    }
  } finally { input.destroy(); }
}

async function get(path) {
  const res = await fetch('https://api.gateio.ws/api/v4/' + path, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('Public feed HTTP ' + res.status);
  return res.json();
}

export async function rules(symbols) {
  const catalog = await get('crossex/rule/symbols');
  return symbols.map(symbol => {
    const row = catalog.find(r => r.symbol === symbol);
    if (row?.state !== 'live' || row.business_type !== 'FUTURE') throw new Error('Unavailable ' + symbol);
    return row;
  });
}

// Public data only. Sequence is assigned on receipt before enqueueing asynchronous work.
export function publicFeed(symbols, end, consume) {
  return new Promise((resolve, reject) => {
    let socket, reconnect, ping, fx, stop, tick;
    let sequence = 0;
    let connGen = 0;
    let done = false;
    let queue = Promise.resolve();
    const finish = error => {
      if (done) return;
      done = true;
      clearTimeout(stop);
      clearTimeout(reconnect);
      clearInterval(fx);
      clearInterval(ping);
      clearInterval(tick);
      socket?.terminate();
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
      queue.then(() => error ? reject(error) : resolve(), reject);
    };
    const interrupt = () => finish();
    const emit = e => {
      if (done || Date.now() >= end) return;
      const event = { ...e, recvSeq: ++sequence, recvTs: Date.now() };
      queue = queue.then(() => consume(event));
      queue.catch(finish);
    };
    const connect = () => {
      connGen++;
      socket = new WebSocket('wss://api.gateio.ws/ws/crossex/public', { handshakeTimeout: 10000 });
      const connection = status => emit({ type: 'conn_event', venue: 'CROSSEX', connGen, status });
      socket.on('open', () => {
        connection('open');
        for (const channel of ['order_book_20', 'ticker']) {
          socket.send(JSON.stringify({ time: Math.floor(Date.now()/1000), event: 'subscribe', channel, payload: symbols }));
        }
        ping = setInterval(() => { if (socket.readyState === WebSocket.OPEN) socket.ping(); }, 20000);
      });
      socket.on('message', raw => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.error) throw new Error(JSON.stringify(msg.error));
          if (msg.event === 'update' && symbols.includes(msg.result?.s)) {
            emit({ type: 'cx_raw', connGen, channel: msg.channel, symbol: msg.result.s, payload: msg.result });
          }
        } catch (error) { finish(error); }
      });
      socket.on('error', () => { connection('error'); socket.terminate(); });
      socket.on('close', () => {
        clearInterval(ping);
        connection('close');
        if (!done) reconnect = setTimeout(connect, 1000);
      });
    };
    async function exchangeRate() {
      const base = { type: 'fx_rate', pair: 'USDC_USDT', source: 'gate_spot_ticker' };
      try {
        const data = await get('spot/tickers?currency_pair=USDC_USDT');
        emit({ ...base, rate: data[0].last });
      } catch { emit({ ...base, rate: null }); }
    }
    if (symbols.includes(HYPERLIQUID)) {
      exchangeRate();
      fx = setInterval(exchangeRate, 30000);
    }
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    stop = setTimeout(interrupt, Math.max(0, end - Date.now()));
    tick = setInterval(() => emit({ type: 'clock' }), 100);
    connect();
  });
}
