"""Independent exact-quantity audit of the XMR / Aster CrossEx path, 100 USDT per leg."""
from decimal import Decimal as D
from pathlib import Path
import hashlib
import json
import sys
import zlib


def rows(path):
    data=zlib.decompressobj(31)
    partial=b''
    with path.open('rb') as f:
        while block:=f.read(65536):
            lines=(partial+data.decompress(block)).split(b'\n')
            partial=lines.pop()
            yield from lines


def vwap(side,q):
    amount=D(0)
    left=q
    for price,available in side:
        fill=min(left,available)
        amount+=fill*price
        left-=fill
        if not left:
            return amount/q
    raise ValueError('insufficient depth')


def main(folder,report):
    expected=json.loads(report.read_bytes())
    r=next(item for item in expected['rows'] if item['base']=='XMR' and item['venue']=='A' and item['usd']==100)
    start,end=expected['start'],expected['end']
    events=iter(rows(folder/'events.ndjson.gz'))
    sha=hashlib.sha256()
    def take():
        line=next(events,None)
        if line is None:
            return [end]
        row=json.loads(line,parse_float=D)
        if row[0]<end:
            sha.update(line+b'\n')
        return row
    costs=[]
    high=[D('-Infinity'),D('-Infinity')]
    widest=D(0)
    low=D('Infinity')
    books={}
    fx=None
    row=take()
    for t in range(start,end,100):
        while row[0]<t:
            if row[2]=='FX':
                fx=row
            elif row[2]=='-' and row[4]=='XMR':
                books.pop(row[3],None)
            elif row[2] in ('L','A') and row[3]=='XMR':
                books[row[2]]=row
            row=take()
        if len(books)!=2 or not fx or not fx[3] or t-fx[0]>60000:
            continue
        if not all(0<=t-b[4]<=2000 and t-b[0]<=2000 for b in books.values()):
            continue
        l,a=books['L'],books['A']
        mid=(D(l[5][0][0])+l[6][0][0])/2
        q=(D(100000)/(mid*fx[4])//1)/1000
        lb,la,ab,aa=(vwap(book[i],q) for book in (l,a) for i in (5,6))
        costs.append(10000*((la-lb)/mid+2*(aa-ab)/(aa+ab)))
        basis=10000*((ab+aa)/(lb+la)-1)
        low=min(low,basis)
        widest=max(widest,basis-low)
        high[0]=max(high[0],10000*(ab/(la*max(fx[4],1))-1))
        high[1]=max(high[1],10000*(lb*min(fx[3],1)/aa-1))
    while row[0]<end:
        row=take()
    assert sha.hexdigest()==expected['sha256']
    costs.sort()
    numbers=[D(100)*len(costs)/expected['samples'],costs[(len(costs)-1)//2],widest,*high]
    checks=[r['coveragePct'],r['depthCostBp']['p50'],r['maxAdverseLongLBp'],r['peakLongLBp'],r['peakShortLBp']]
    assert all(abs(x-D(str(y)))<D('0.000006') for x,y in zip(numbers,checks)), (numbers,checks)
    print('XMR/Aster audit passed',len(costs),'valid samples',checks)


if __name__=='__main__':
    main(Path(sys.argv[1]),Path(sys.argv[2]))
