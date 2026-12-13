"""Independent duration attribution for the preregistered 300-second Aster sample."""
import collections
from decimal import Decimal
import hashlib
import json
from pathlib import Path
import sys

folder = Path('.local-data/eth-aster-screen')
report = json.loads(Path(sys.argv[1]).read_text())
raw = (folder / 'raw.ndjson').read_bytes()
assert hashlib.sha256(raw).hexdigest() == report['sha256']
start = report['start']
end = start + report['duration']
ticks = {}
books = {}
durations = collections.Counter()
last = start
qty = Decimal(report['qty'])

def advance(now):
    global last
    if len(ticks) < 2 or len(books) < 2:
        durations['missing'] += now - last
    else:
        expiry = min(*[min(r['recvTs'], r['payload']['ts']) + 2000 for r in ticks.values()],
                     *[min(r['recvTs'], r['payload']['ts']) + 15000 for r in books.values()])
        valid = max(0, min(now, expiry) - last)
        durations['expired'] += now - last - valid
        thin = sorted(k + '-' + side for k, r in ticks.items() for side in ('bs', 'as')
                      if Decimal(r['payload'][side]) < qty)
        durations[','.join(thin) or 'both'] += valid
    last = now

for r in map(json.loads, raw.splitlines()):
    if r['type'] == 'clock':
        continue
    advance(r['recvTs'])
    if r['type'] == 'conn_event':
        ticks.clear()
        books.clear()
        continue
    venue = r['symbol'].split('_')[0]
    p = r['payload']
    assert p['ts'] <= last
    if r['channel'] == 'ticker':
        ticks[venue] = r
    else:
        for side in ('a', 'b'):
            assert sum(Decimal(size) for price, size in p[side]) >= qty
        books[venue] = r
advance(end)
assert sum(durations.values()) == report['duration']
assert durations['both'] == report['bothWaysMs']
assert not any('BINANCE-bs' in k for k in durations)
both_missing = sum(ms for k, ms in durations.items()
                   if 'ASTER-as' in k and ('ASTER-bs' in k or 'BINANCE-as' in k))
assert report['validMs'] == report['duration'] - durations['missing'] - durations['expired'] - both_missing
print(json.dumps(dict(sorted(durations.items())), indent=2))
