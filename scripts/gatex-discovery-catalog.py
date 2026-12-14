"""List exact names in the selected Gatex cohort. No account access or trading."""
import csv
import json
import sys
from urllib.request import Request, urlopen

COHORT = ('HYPE', 'SUI', 'PUMP', 'ENA', 'WLD', 'ZEC', 'ETH', 'SOL')


def fetch(url, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    req = Request(url, data=data, headers={'User-Agent': 'Gatex-catalog/1.0', 'Content-Type': 'application/json'})
    with urlopen(req, timeout=15) as response:
        return json.load(response)


def unique(rows):
    result = {}
    for base, name in rows:
        if base not in COHORT:
            continue
        if base in result:
            raise ValueError(f'Ambiguous symbol for {base}')
        result[base] = name
    return result


def main():
    bn = fetch('https://fapi.binance.com/fapi/v1/exchangeInfo')['symbols']
    grvt = fetch('https://market-data.grvt.io/full/v1/instruments',
                 {'kind': ['PERPETUAL'], 'is_active': True, 'limit': 500})['result']
    extended = fetch('https://api.starknet.extended.exchange/api/v1/info/markets')['data']
    cx = fetch('https://api.gateio.ws/api/v4/crossex/rule/symbols')

    def cross(venue, quote):
        return unique((r['symbol'].split('_')[2], r['symbol']) for r in cx
                      if r['state'] == 'live' and r['business_type'] == 'FUTURE'
                      and r['symbol'].startswith(venue + '_FUTURE_')
                      and len(r['symbol'].split('_')) == 4 and r['symbol'].endswith('_' + quote))

    columns = {
        'binance_native': unique((r['baseAsset'], r['symbol']) for r in bn
                                 if r['contractType'] == 'PERPETUAL' and r['quoteAsset'] == 'USDT'
                                 and r['status'] == 'TRADING'),
        'grvt_native': unique((r['base'], r['instrument']) for r in grvt
                              if r['kind'] == 'PERPETUAL' and r['quote'] == 'USDT'
                              and r['asset_class'] == 'CRYPTO' and 'ORDERBOOK' in r['venues']
                              and r['status'] == 'ACTIVE'),
        'extended_native': unique((r['assetName'], r['name']) for r in extended
                                  if r['active'] and r['type'] == 'PERPETUAL' and r['category'] == 'Crypto'
                                  and r['isRfq'] is False and r['status'] == 'ACTIVE'),
        'binance_crossex': cross('BINANCE', 'USDT'),
        'aster_crossex': cross('ASTER', 'USDT'),
        'lighter_crossex': cross('LIGHTER', 'USDC'),
    }
    output = csv.writer(sys.stdout, lineterminator='\n')
    output.writerow(['base', 'group', *columns])
    for base in COHORT:
        group = 'control' if base in ('ETH', 'SOL') else 'discovery'
        output.writerow([base, group, *(mapping.get(base, '') for mapping in columns.values())])


if __name__ == '__main__':
    main()
