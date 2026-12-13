"""Recompute both legs, fees, settlements and UTC concentration from the sealed ledgers."""
from collections import defaultdict
from datetime import datetime, timezone
from decimal import Decimal as D, ROUND_HALF_UP
import hashlib
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
summary = json.loads((root / 'summary.json').read_text())
raw = (root / 'trades.ndjson').read_bytes()
assert hashlib.sha256(raw).hexdigest() == summary['ledger']
rows = defaultdict(list)
for line in raw.splitlines():
    r = json.loads(line)
    rows[r['id']].append(r)
assert len(set(s['id'] for s in summary['scenarios'])) == 18
print('# ETH 双源重放', summary['utc'][:10])
print()
print('UTC 从', summary['utc'], '至', summary['endExclusive'], '，右端不含。原始事件', summary['count'],
      '条，使用', summary['used'], '条，去重结算', summary['settlements'], '条。')
print()
print('执行版本 [bd91c37](https://github.com/weixb1818-cmyk/gate-crossex/tree/bd91c37)。'
      '采用 [A2](../GATEX_WORK_PLAN.md#重放规则) 的 VIP 0 成本情景。账户净额待核，生产额度为零。'
      '以下按模拟同步足量成交核算，未模拟排队、单腿风险和修复，不能视为实际可成交利润。')
print()
print('[逐笔台账](trades.ndjson) 含信号及到达时双腿价格、方向、时间和序号，空文件表示无成交。'
      '[18 组明细](summary.json) 含源文件摘要、按事件统计的拒绝原因、未决单和分时净额。'
      '覆盖为满足双向深度且至少一个开仓方向一档足量的有效时长占整窗比例，报价过期立即截断。')
print()
print('金额单位为 USDT。决策含开、平两类，拒单列只计模拟到达时失效。期末为每腿 ETH，完整净额含期末同量平仓估值。'
      '最佳笔、最佳小时及剔除结果只计算已平净额。空缺表示无对应样本或无法估值。')
print()
print('|年龄秒|延迟毫秒|每次额外 bp|覆盖 %|决策|拒单|闭环|手续费|额外摩擦|资金费|已平净额|最佳笔|剔除后|最佳小时|剔除后|期末|完整净额|判定|')
print('|' + '---:|' * 18)
def fmt(n):
    return '—' if n is None else f'{D(n):.6f}'
for s in summary['scenarios']:
    trades = rows.pop(s['id'], [])
    closed = [r for r in trades if not r['open']]
    assert len(closed) == s['closed'] and len(trades) == len(closed) + int(s['open'])
    assert s['decisions'] == len(trades) + len(closed) + sum(s['arrivalsRejected'].values()) + int(bool(s['pending']))
    hourly = defaultdict(D)
    for r in trades:
        entry = r['entry']
        exit_fill = r.get('exit') or r.get('mark')
        for event in (entry, r.get('exit')):
            if event:
                assert event['at'] - event['signal']['at'] == s['delayMs']
                assert event['generation'] == event['signal']['generation']
        qty = D(entry['qty'])
        assert qty == D('0.5')
        legs = [e[side] for e in (entry, exit_fill) if e for side in ('buy', 'sell')]
        turnover = sum(D(l['price']) * D(l['fx']) * qty for l in legs)
        assert turnover * D('0.0005') == D(r['fees'])
        assert turnover * s['extraBps'] / 10000 == D(r['friction'])
        if not exit_fill or not r['fundingKnown']:
            assert r['net'] is None
            continue
        pnl = D(0)
        for a, b, sign in [('buy', 'sell', 1), ('sell', 'buy', -1)]:
            assert entry[a]['symbol'] == exit_fill[b]['symbol']
            pnl += sign * qty * (D(exit_fill[b]['price']) - D(entry[a]['price'])) * D(exit_fill[b]['fx'])
        for f in r['funding']['legs']:
            sign = -1 if entry['buy']['symbol'].startswith(f['venue'] + '_') else 1
            native = (sign * qty * D(f['refPriceNative']) * D(f['fundingRate'])).quantize(D('1e-8'), ROUND_HALF_UP)
            pnl += (native * D(f['fxRate'])).quantize(D('1e-8'), ROUND_HALF_UP)
        assert pnl - D(r['fees']) - D(r['friction']) == D(r['net'])
        if not r['open']:
            hour = datetime.fromtimestamp(exit_fill['at'] / 1000, timezone.utc).strftime('%Y-%m-%dT%H:00Z')
            hourly[hour] += D(r['net'])
    for key in ('fees', 'friction'):
        assert D(s[key]) == sum(D(r[key]) for r in trades)
    if s['realized'] is not None:
        assert dict(hourly) == {k: D(v) for k, v in s['hourly'].items()}
        total = sum(hourly.values())
        assert total == D(s['realized'])
        if closed:
            assert total - max(D(r['net']) for r in closed) == D(s['exBest'])
            assert total - max(hourly.values()) == D(s['exHour'])
    if s['full'] is not None:
        assert sum(D(r['net']) for r in trades) == D(s['full'])
    print('', s['ageMs']//1000, s['delayMs'], s['extraBps'], f"{s['coverageMs']/864000:.3f}",
          s['decisions'], sum(s['arrivalsRejected'].values()), s['closed'],
          *(fmt(s[k]) for k in ['fees','friction','funding','realized','best','exBest','bestHour','exHour']),
          '0.500' if s['open'] else '0', fmt(s['full']), s['verdict'], '', sep='|')
assert not rows
key = summary['utc'][:10].replace('-', '')
print()
print('复算需在仓库根目录保留 A1 原始录盘、清单和费率快照。仅复核已交付台账可单独运行最后一行。')
print()
print('''```bash
npm run build:packages && npm run build -w apps/backend''')
print('node scripts/replay-eth-pair.mjs', key)
print('python3 scripts/audit-eth-replay.py docs/eth-replay-' + key)
print('```')
