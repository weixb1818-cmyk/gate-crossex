"""Recheck the preselected direction over the most recent 24 settlement hours."""
from datetime import datetime, timezone
from decimal import Decimal as D
from pathlib import Path
import csv
import json
import runpy
import sys

fund = runpy.run_path(str(Path(__file__).with_name('lighter-funding.py')))
hour = fund['HOUR']


def main(base, dest, cutoff):
    end = int(datetime.fromisoformat(cutoff).timestamp()*1000)
    if end % hour or end-hour > datetime.now(timezone.utc).timestamp()*1000:
        raise ValueError('cutoff must follow the last settled hour')
    start = end-24*hour
    folder = base / f'roll-{end}'
    folder.mkdir(exist_ok=True)
    rules = json.loads((base/'L2/meta.json').read_text())['rules']
    periods = {r['symbol']: int(r['fundingIntervalHours']) for r in json.loads((base/'af.json').read_text())}
    source = Path(__file__).resolve().parents[1]/'docs/gatex-discovery/lighter/funding-7d.csv'
    result = []
    for r in csv.DictReader(source.read_text().splitlines()):
        if r['gap'] or int(r['positive_days'])<5 or D(r['last_less_fee_and_4bp'])<=0:
            continue
        a,v = r['base'],r['other']
        assert r['long']=='L' and r['short']==v
        row = {'base': a,'other': v,'start':start,'end':end,'status':'OK'}
        def amounts(venue, spec):
            records = list(fund['history'](folder,venue,a,spec,start,end))
            daily = fund['daily'](records,start,1)[0]
            latest = sum((bps for t,bps,_ in records if end-6*hour<=t<end),D(0))
            return daily,latest
        try:
            left,l6=amounts('L',rules[a]['L']['id'])
            right,r6=amounts(v,periods.get(a+'USDT'))
            row.update(long_L_bp=-left,short_other_bp=right,diff24_bp=right-left,
                       diff6_bp=r6-l6,before_depth_bp=right-left-fund['COST'][v]-4)
        except (ValueError, KeyError, TypeError, ArithmeticError, OSError) as exc:
            row['status']='MISSING '+str(exc)[:80]
        result.append(row)
    with dest.open('w') as out:
        writer=csv.DictWriter(out,fieldnames='base other start end status long_L_bp short_other_bp diff24_bp diff6_bp before_depth_bp'.split(),lineterminator='\n')
        writer.writeheader()
        writer.writerows(result)


if __name__=='__main__':
    main(Path(sys.argv[1]),Path(sys.argv[2]),sys.argv[3])
