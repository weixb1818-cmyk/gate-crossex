"""Read-only discovery by equal notional funding differential, with strict time buckets."""
from collections import Counter
from datetime import datetime, timezone
from decimal import Decimal as D
import csv
import hashlib
import json
from pathlib import Path
import sys
import time
import urllib.request

HOUR = 3600000
START = int(datetime.fromisoformat('2026-12-07T00:00:00+00:00').timestamp()*1000)
END = START + 168 * HOUR
COST = {'G': D(9), 'A': D(10), 'E': D(7)}
SEED = 'HYPE SUI PUMP ENA WLD ZEC ETH SOL'.split()


def read(path):
    return json.loads(path.read_text())


def download(path, url, payload=None):
    if path.exists():
        return read(path)
    req = urllib.request.Request(url, data=json.dumps(payload).encode() if payload else None,
                                 headers={'User-Agent': 'Gatex/1.0', 'Content-Type': 'application/json'})
    for retry in range(3):
        try:
            time.sleep(.28)
            with urllib.request.urlopen(req, timeout=12) as response:
                raw = response.read()
            obj = json.loads(raw)
            path.write_bytes(raw)
            return obj
        except OSError:
            if retry == 2:
                raise
            time.sleep(3*(retry+1))


def history(root, v, a, market, start=START, end=END):
    path = root / f'{v}-{a}.json'
    if v == 'L':
        url = ('https://mainnet.zklighter.elliot.ai/api/v1/fundings?resolution=1h'
               f'&start_timestamp={start//1000-3600}&end_timestamp={end//1000-1}&count_back={(end-start)//HOUR+2}&market_id={market}')
        for r in download(path, url)['fundings']:
            sign = {'long': 1, 'short': -1}[r['direction']]
            yield int(r['timestamp'])*1000, sign * abs(D(r['rate'])) * 100, 1
    elif v == 'E':
        url = f'https://api.starknet.extended.exchange/api/v1/info/{a}-USD/funding?startTime={start}&endTime={end-1}'
        for r in download(path, url)['data']:
            yield int(r['T']), D(r['f'])*10000, 1
    elif v == 'G':
        payload = {'instrument': a+'_USDT_Perp', 'limit': 200, 'start_time': str(start*10**6),
                   'end_time': str(end*10**6-1)}
        for r in download(path, 'https://market-data.grvt.io/full/v1/funding', payload)['result']:
            yield int(r['funding_time'])//10**6, D(r['funding_rate'])*100, int(r['funding_interval_hours'])
    else:
        url = f'https://fapi.asterdex.com/fapi/v1/fundingRate?symbol={a}USDT&startTime={start}&endTime={end-1}&limit=200'
        for r in download(path, url):
            yield int(r['fundingTime']), D(r['fundingRate'])*10000, market


def daily(records, start=START, days=7):
    hits = set()
    sums = [D(0)]*days
    interval = None
    for t, bps, step in records:
        if not start <= t < start+days*24*HOUR:
            continue
        if step not in (1, 2, 4, 8) or interval not in (None, step):
            raise ValueError('interval_change')
        interval = step
        h, residual = divmod(t-start, HOUR)
        if residual > 60000 or (t//HOUR) % step or h in hits or not bps.is_finite():
            raise ValueError('bad_slot')
        hits.add(h)
        sums[h//24] += bps
    if not interval or hits != set(range((-start//HOUR)%interval, 24*days, interval)):
        raise ValueError(f'incomplete_{len(hits)}')
    return sums


def main(base, dest):
    download(base/'li.json', 'https://mainnet.zklighter.elliot.ai/api/v1/orderBooks')
    download(base/'ex.json', 'https://api.starknet.extended.exchange/api/v1/info/markets')
    download(base/'gr.json', 'https://market-data.grvt.io/full/v1/instruments',
             {'kind':['PERPETUAL'], 'is_active':True,'limit':500})
    download(base/'cx.json', 'https://api.gateio.ws/api/v4/crossex/rule/symbols')
    download(base/'af.json', 'https://fapi.asterdex.com/fapi/v1/fundingInfo')
    folder = base / 'funding'
    folder.mkdir(exist_ok=True)
    lighter = {x['symbol']: x['market_id'] for x in read(base/'li.json')['order_books']
               if x['market_type']=='perp' and x['status']=='active' and D(x['multiplier'])==1
               and not x['is_frozen'] and D(x['taker_fee'])==0}
    gr = {x['base']: x['funding_interval_hours'] for x in read(base/'gr.json')['result']
          if x['kind']=='PERPETUAL' and x['quote']=='USDT' and x['asset_class']=='CRYPTO'
          and x['status']=='ACTIVE' and 'ORDERBOOK' in x['venues']}
    ex = {x['assetName']: 1 for x in read(base/'ex.json')['data'] if x['active'] and x['type']=='PERPETUAL'
          and x['category']=='Crypto' and x['isRfq'] is False and x['status']=='ACTIVE'}
    intervals = {x['symbol']: int(x['fundingIntervalHours']) for x in read(base/'af.json')}
    ast = {x['symbol'].split('_')[2]: intervals.get(x['symbol'].split('_')[2]+'USDT')
           for x in read(base/'cx.json') if x['symbol'].startswith('ASTER_FUTURE_')
           and x['symbol'].endswith('_USDT') and x['state']=='live'}
    assets = set(lighter) & (set(ex) | set(gr))
    listings = {'L': lighter, 'G': gr, 'E': ex, 'A': ast}
    rows = []
    for a in SEED + sorted(assets-set(SEED)):
        sums, gaps = {}, {}
        for v, book in listings.items():
            if a not in book:
                continue
            try:
                sums[v] = daily(history(folder,v,a,book[a]))
            except (OSError, KeyError, ValueError, TypeError, ArithmeticError) as e:
                gaps[v] = v+'_'+str(e)[:55]
        for v in COST:
            if a not in listings[v]:
                continue
            row = {'base':a,'other':v,'gap':gaps.get('L',gaps.get(v,''))}
            rows.append(row)
            if row['gap']:
                continue
            diff = [y-x for x,y in zip(sums['L'],sums[v])]
            sign = 1 if sum(diff)>=0 else -1
            d = [sign*x for x in diff]
            row.update(long='L' if sign>0 else v, short=v if sign>0 else 'L',
                       positive_days=sum(x>0 for x in d), week_bp=sum(d), last_day_bp=d[-1],
                       roundtrip_fee_bp=COST[v], last_less_fee_and_4bp=d[-1]-COST[v]-4)
            row.update({f'dec_{7+i:02}':x for i,x in enumerate(d)})
        print(a, gaps,flush=True)
    rows.sort(key=lambda r:r.get('last_less_fee_and_4bp', D('-Infinity')), reverse=True)
    with dest.open('w') as out:
        writer = csv.DictWriter(out,fieldnames=list(max(rows,key=len)),lineterminator='\n')
        writer.writeheader()
        writer.writerows(rows)
    print(Counter(r['gap'] for r in rows))
    with (base/'funding.sha256').open('w') as log:
        for path in sorted(folder.glob('*.json')):
            print(hashlib.sha256(path.read_bytes()).hexdigest(), path.name, file=log)
    print(datetime.now(timezone.utc))


if __name__ == '__main__':
    main(Path(sys.argv[1]),Path(sys.argv[2]))
