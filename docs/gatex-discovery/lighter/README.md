# Lighter 原生对冲　结算与盘口筛选

[窗口登记及进度](../README.md) · [七日费差明细](funding-7d.csv) · [七日结算原件摘要](funding.sha256) · [开窗后第一份滚动复核](rolling-05.csv)

## 线索来源

2026 年 12 月 7 日至 13 日，按 UTC 完整七天取已结算费率。先用 Lighter 原生、未冻结、乘数为一的永续合约与 GRVT 或 Extended 的加密订单簿合约按基础资产代码求交集，再为这些资产匹配 CrossEx 的 Aster USDT 永续。63 个同名标的，GRVT 60 条、Extended 33 条、Aster 62 条。尚未逐一核实 63 个项目的指数成分、账户可用性与合约等价性。仅作为搜索候选池。

以相同名义额估算两腿结算现金流。代码 L、G、E、A、B 分别代表 Lighter、GRVT、Extended、Aster、Binance。每个场所先逐个结算时点查缺、去重检查、按 UTC 日加总。正费率表示多头支付，做多 L 的费差为另一腿费率减 L 费率。先在七天合计中选择收款方向，再统计该方向收款天数，结果带有事后选择偏差。七日初筛决定补录对象，未做同样本收益承诺。

| 数据源 | 取数与限制 |
| --- | --- |
| [Lighter](https://docs.lighter.xyz/api/funding/fundings) | 逐小时读取，rate 按百分数乘 100 转 bp，[direction 表示支付方](https://levee.trade/docs/perps)。使用公开展示精度。[资金费规则](https://docs.lighter.xyz/trading/funding) |
| [GRVT](https://api-docs.grvt.io/market_data_api/) | 取实际 funding_rate 百分数乘 100，纳秒转毫秒，按返回周期核对。 |
| [Extended](https://api.docs.extended.exchange/) | 用 funding 历史小数费率乘 10,000，[每小时核对](https://docs.extended.exchange/trading/funding-payments)。过滤 RFQ。 |
| [Aster](https://fapi.asterdex.com/fapi/v1/fundingInfo) | 使用原生历史 fundingRate 小数乘 10,000，按 fundingIntervalHours 检查。盘口与公开手续费采用 CrossEx，账户实际资金费传递和结算尚待核实。 |

按同一方向至少五天正收款，最后一日超过往返双腿费用与四次各 1 bp 摩擦，得到 XMR × G/A、AVNT × G、XTEN × E、WLFI × G/A。均为多 Lighter。对照[第一份滚动复核](rolling-05.csv)，时间从 UTC 12 月 13 日 06:00 到 14 日 05:00，含首尾整点。XMR × 两场所均为 43.54 bp，其中 Lighter 多头贡献 40.54 bp。WLFI × Aster 仅 11.93 bp，已低于 14 bp 的往返费和摩擦假设。所有费差都未计基差、盘口、换汇和资金占用，账户净额待核。

## 盘口口径

每 100 ms 采样，仅使用该毫秒前的最新已接收行情。按两腿步长最小公倍数向下取整，双边前十档均须满足数量和最低名义额，分别计算四个方向的成交均价。覆盖分母为连续窗口全长。新鲜度按平台公开源时间判定，低频更新造成的过期也会扣减覆盖。延迟为公开费率档位和网络情景假设，未实测私有订单延迟。

价差线索必须同时通过原币比较和 USDC/USDT 敏感性比较。后者将 Lighter 与 Extended 按 USDC 情景折算，买入取卖一、卖出取买一，GRVT 和 Aster 按 USDT。没有假设整个期货名义额发生真实换汇。达标事件按首个连续区间计数，在 400/800 ms 内按原数量检查每个网格点。失效后须观察到价差回落才重新计数，断流本身不触发第二次信号。持续达标次数不等于已成交或已平仓次数。

资金费筛选用双边买卖均价之差估计同时开平的盘口成本。原币基差定义为另一腿中价除以锚腿中价再减一。先后两个时点间的最大上升幅度对多 L 空另一腿构成压力。作为事后压力情景，其起止时点并非预测的进出场点。同期真实出入金、地域、账户资格、私有成交和奖励均未核实，积分不入账，禁止据此发单。

## 复核命令

仓库根目录运行。完整行情保留在录盘机，每次复核使用新的输出目录。完整窗口要求接收序号连续、收窗回执正确、解压后原始记录 SHA-256 一致。前十分钟只读取两份录盘的相应前缀。

```bash
raw=.local-data/lighter-v1
out=$(mktemp -d)
python3 scripts/lighter-funding.py "$raw" "$out/funding-7d.csv"
cmp "$out/funding-7d.csv" docs/gatex-discovery/lighter/funding-7d.csv
node --test scripts/lighter-scan.test.mjs
python3 scripts/lighter-funding.test.py
bash scripts/lighter-window.sh prefix "$out/first-ten" "$raw"
# 待两个窗口都收窗后运行
bash scripts/lighter-window.sh closed "$out/six-hours" "$raw"
```

## 收窗和发布

[收窗脚本](../../../scripts/lighter-publish.sh) 从固定代码归档运行。两个回执齐备且时间、序号和 SHA-256 复核通过后，分别生成汇总和分钟健康日志。滚动费差更新到 UTC 11:00 整点，其中最后 6 个结算小时与两个窗口内跨过的整点一致。使用独立 Git 工作树向 main 提交本次报告，避免带入开发目录内的其他改动。若原件不完整或命令失败则保留日志，不能认定已交付。

### XMR 独立复核

[十进制审计脚本](../../../scripts/lighter-xmr-audit.py) 从压缩录盘按原接收顺序独立读取 XMR 与 CrossEx Aster。用两腿共同步长 0.001 XMR、每腿目标约 100 USDT，逐档重新计算数量、覆盖率、同时进出成本中位数、两个方向毛价差峰值和最大不利基差变动。对比原始记录摘要及扫描结果。可在录盘机执行以下命令。

```bash
python3 scripts/lighter-xmr-audit.py .local-data/lighter-v1/L2 docs/gatex-discovery/lighter/first-ten/L2.json
```

## 前十分钟复核结果

[双窗十分钟明细](first-ten/README.md) 中，六条资金费线索按每腿约 100 USDT 筛选，仅 XMR × CrossEx Aster 达到 90% 双向覆盖。预登记的六小时窗口仍在采集时，以下仅为阶段观察。历史费差方向为多 Lighter 原生 XMR 永续、空 `ASTER_FUTURE_XMR_USDT`，与同期较大价差的交易方向相反。

| 每腿目标 USDT | 有效覆盖 | 800 ms 后仍双向足量 | 盘口成本中位数 bp | 最大不利基差变动 bp | 估算压力余量 bp |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | 99.97% | 100% | 7.43 | 17.98 | 4.13 |
| 100 | 99.97% | 100% | 7.73 | 17.73 | 4.09 |
| 250 | 99.97% | 100% | 8.16 | 16.37 | 5.01 |

压力余量采用未舍入数据计算。十分钟内 100 USDT 档有效 5,998 / 6,000 个网格点，十进制独立复核一致。最近 24 个结算小时的 43.54 bp 费差减 10 bp 手续费、4 bp 摩擦和上表后两项成本后，剩余约 4.09 bp。若只看最后六个结算小时，费差为 6.53 bp，连往返手续费都无法覆盖。800 ms 后深度足量不保证限价成交。同一时段空 Lighter 的最大毛差 47.56 bp，持续信号只有一段，未证明实现回归退出。暂不入围独立窗口。
