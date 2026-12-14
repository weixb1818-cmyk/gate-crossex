"""Join, without adding, contemporaneous depth and historical funding evidence."""
import csv
from datetime import datetime, timezone
import json
from pathlib import Path
import sys

NAMES = {'G':'GRVT', 'E':'Extended', 'A':'Aster (CrossEx)'}


def num(n):
    return '—' if n is None else f'{float(n):.2f}'


def utc(t):
    return datetime.fromtimestamp(int(t)/1000,timezone.utc).strftime('%m-%d %H:%M:%S')


def screen(row, funding):
    depth = row['depthCostBp']
    if not depth or funding['status'] != 'OK':
        return None,None,'证据缺失'
    # Cost sensitivity only. The funding period and the sampled depth need not coincide.
    margin = float(funding['before_depth_bp'])-depth['p50']
    adverse = margin-row['maxAdverseLongLBp']
    if row['coveragePct'] < 90:
        verdict = '覆盖不足'
    elif margin <= 0:
        verdict = '费差不足'
    elif adverse <= 0:
        verdict = '基差压力未过'
    else:
        verdict = '保留观察'
    return margin,adverse,verdict


def render(l1,l2,rolling):
    assert len(l1['rows'])==72 and len(l2['rows'])==27
    assert len(rolling)==6 and l1['full']==l2['full']
    title='六小时初筛' if l1['full'] else '前十分钟接入核验'
    print('# Lighter 对冲研究　'+title+'（2026-12-14）')
    print()
    for name,data in [('L1',l1),('L2',l2)]:
        assert data['samples'] == (data['end']-data['start'])//100
        assert data['samples']==(216000 if data['full'] else 6000)
        for r in data['rows']:
            assert abs(100*(1-sum(r['invalid'].values())/data['samples'])-r['coveragePct'])<.00001
        print(f"- [{name} 明细]({name}.json) UTC {utc(data['start'])} 至 {utc(data['end'])}，共 {data['events']:,} 条记录。")
    print()
    print('## 资金费线索')
    print()
    print(f"方向沿用七日初筛，均为多 Lighter、空表内场所。"
          f"[结算数据](rolling.csv) 取 UTC {utc(rolling[0]['start'])} 至 {utc(rolling[0]['end'])} 之间的整点，"
          "左闭右开。每腿目标约 100 USDT。除百分比外单位均为 bp，1 bp 为 0.01%。")
    print()
    print('|标的|另一腿|双向覆盖 %|800 ms 后仍可报价 %|24h 费差|末 6h 费差|往返手续费|盘口中位成本|余量|最大不利基差变动|压力余量|判断|')
    print('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|')
    for f in rolling:
        r=next(x for x in l2['rows'] if (x['base'],x['venue'],x['usd'])==(f['base'],f['other'],100))
        margin,adverse,verdict=screen(r,f)
        print('|',f['base'],'|',NAMES[f['other']],'|',num(r['coveragePct']),'|',num(r['arrival800Pct']),'|',
              num(f['diff24_bp'] or None),'|',num(f['diff6_bp'] or None),'|',num(r['feeBp']),'|',
              num((r['depthCostBp'] or {}).get('p50')),'|',num(margin),'|',num(r['maxAdverseLongLBp']),'|',
              num(adverse),'|',verdict,'|')
    print()
    print('余量按过去 24 个结算小时的等名义费差减往返手续费、四次各 1 bp 额外摩擦和双腿同时开平的盘口成本中位数。'
          '压力余量再减本次盘口样本中另一腿相对 Lighter 的原币中价比率从先低到后高的最大上升幅度。'
          '未覆盖完整持仓周期、汇兑、资金调拨、利息和真实成交偏差。两段历史数据不可视为同一笔交易，不能据此报告收益。'
          '覆盖按整个窗口计算，800 ms 比例仅以起始可用且到达仍在窗内的样本为分母，到达时要求同代同量双向深度。')
    print()
    print('## 价差方向')
    print()
    print('仅列每腿约 100 USDT 且至少出现一次连续 800 ms 超过压力门槛的组合。'
          '压力门槛为另一腿两次吃单费、四次各 1 bp 摩擦和 1 bp 退出缓冲之和。'
          '原始报价和按 USDC/USDT 买卖价折算的敏感性场景取较低毛差。持续报价只计一次，未模拟实际成交或资金费。')
    print()
    print('|资产|另一腿|双向覆盖 %|多 Lighter 峰值 bp|空 Lighter 峰值 bp|触发次数|持续 800 ms 次数|')
    print('|---|---|---:|---:|---:|---:|---:|')
    hits=0
    for r in l1['rows']+l2['rows']:
        if r['usd']!=100 or not r['stress']['persisted']:
            continue
        hits+=1
        print('|',r['base'],'|',NAMES[r['venue']],'|',num(r['coveragePct']),'|',num(r['peakLongLBp']),'|',
              num(r['peakShortLBp']),'|',r['stress']['episodes'],'|',r['stress']['persisted'],'|')
    if not hits:
        print('|无|—|—|—|—|—|—|')
    print()
    print('方向相反的价差与资金费不可相加。若多 Lighter 的价差为负，开仓处于溢价一侧，'
          '溢价进一步扩大或收窄对两种方向的影响相反。只有逐笔模拟、实际结算对账和独立验证后才能评估可执行性。')
    print()
    print('## 锚腿新鲜度')
    print()
    print('|资产|Lighter 有效报价 %|与 Binance 同时有效 %|相对 Binance 中位偏差 bp|')
    print('|---|---:|---:|---:|')
    for a,r in {**l1['anchors'],**l2['anchors']}.items():
        print('|',a,'|',num(r['freshPct']),'|',num(r['referencePct']),'|',num((r['vsBinanceBp'] or {}).get('p50')),'|')
    print()
    print('Binance 仅供比较。报价有效要求接收及源时间在 2 秒内，未订阅对照时相对偏差留空。'
          '各组合 50、100、250 USDT 的覆盖、方向、缺口与峰值时间及序号见本页顶部明细。'
          '本次只读，实盘额度 0，账户净额待核。')


if __name__=='__main__':
    directory=Path(sys.argv[1])
    render(*(json.loads((directory/(name+'.json')).read_text()) for name in ['L1','L2']),
           list(csv.DictReader((directory/'rolling.csv').read_text().splitlines())))
