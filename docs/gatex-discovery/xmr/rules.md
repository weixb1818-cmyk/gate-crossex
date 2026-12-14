# P1　XMR 两腿核对与模拟约定

2026-12-14 北京时间 20:14。沿用 [771e4b3 冻结的收尾计划](https://github.com/weixb1818-cmyk/gate-crossex/blob/771e4b3/docs/gatex-discovery/README.md#收尾计划)。只使用 L2 录盘和同窗结算。目录取自开窗当日留存的原生接口，见[提取值、结算记录和源文件摘要](inputs.json)。

| 核对项 | Lighter Core，L | Extended，E |
| --- | --- | --- |
| 永续 | [77，XMR](https://mainnet.zklighter.elliot.ai/api/v1/orderBooks)，乘数 1 | [XMR-USD](https://api.starknet.extended.exchange/api/v1/info/markets)，Monero 订单簿，排除 RFQ。按[基础资产数量](https://api.docs.extended.exchange/)下单，1 单位对应 1 XMR |
| 最小量 / 量步长 / 报价步长 | 0.010 / 0.001 / 0.001，最低名义额 10 | 0.01 / 0.01 / 0.01。目录无独立最低名义额字段，按最小数量校验 |
| 价格 | [指数由多个预言机提供，标记价结合市场数据](https://docs.lighter.xyz/trading/fair-price-marking) | [订单簿市场由 Stork 提供指数和标记价](https://docs.extended.exchange/markets/oracle-prices/crypto-markets) |
| 计价及现金流 | [Core 以 USDC 核算](https://docs.lighter.xyz/trading/multi-asset-margin) | USD 报价，[资金费计入 USDC 余额](https://docs.extended.exchange/trading/funding-payments) |
| 订单 | [限价、IOC、Reduce-Only](https://docs.lighter.xyz/trading/order-types-and-matching) | [限价、IOC、reduceOnly](https://api.docs.extended.exchange/) |
| 常规吃单公开费率 | [Standard 0，附加延迟 300 ms](https://docs.lighter.xyz/trading/trading-fees) | [一级加密永续 3.5 bp](https://docs.extended.exchange/trading/trading-fees-and-rebates) |
| UTC 每小时结算 | [公开历史](https://docs.lighter.xyz/api/funding/fundings) 的每 XMR 金额 value，direction 为支付方 | [公开费率](https://api.starknet.extended.exchange/api/v1/info/XMR-USD/funding?startTime=1797225465000&endTime=1797247064999) × 有符号仓位 × 标记价，正费率多头付费 |

同一标的、同量线性敞口可以模拟。指数成分、强平和账户权益独立。未登录私有账户，地区、API 下单资格、账户实际费率、抵押品限制及真实成交未验证。无真实资金或转账。若涉及 E 结算，缺精确成交时标记价时用[对应分钟标记价](https://api.starknet.extended.exchange/api/v1/info/candles/XMR-USD/mark-prices?interval=PT1M&limit=330&endTime=1797246060000)开盘估计，并列高低界限。仅用于事后记账，触及决定性边界时判证据不足。按整点之前持仓归属，报告两端原生现金流，结算时间戳另留。

## 首次回放前补齐的工程约定

- 每端独立起始 120 USDC，模拟 1 倍占用，不借款、不调拨。按保护价名义额 N 预留 N、10% 修复余量和两次费用及摩擦，向上取整到分。压力档 N 为 100 时，L 需要 110.02，E 需要 110.09。逐笔按各自实际 N 检查，任一端本地余额不足则两腿都拒绝。此为研究预算，不是场所最低存款或强平保证。
- 复用旧扫描器按 100 ms 网格从空仓全量重建。每次独立触发立即决策，持续确认仅用于旁证。两端同时发出独立限价 IOC，保护价取决策时该侧走满的最差一档，零追价。按各自到达时可见深度在限价内撮合，允许部分成交。挂单前须满足价差门槛，提交后不能以后续价差撤销已经在途的订单。到达无有效行情标为未证实并锁定，不能假定流动性。
- 两端终态均确认且等量、正数才建立配对仓位。不等量入场整批只减仓清理。退出未平部分也仅允许减仓，按新鲜盘口保护价重试，绝不反手。单侧无报价则等待，未知回报查单，未确认、低于可下门槛的残量或未修复时禁止新开。满 30 分钟即尝试退出。期末不得强制视为成交。
- 基线 E/L 到达 100/400 ms，压力 500/800 ms，每次压力摩擦 1 bp。入场严格超过 8/12 bp，退出同量反向价差至少为零，均沿用双向折算检验。头寸同量对冲，现金账本用 USDC；用录盘的 USDC/USDT 买卖价换算目标规模、检验信号。两腿留在各自账户，无实际兑换、借款、转账或积分收益。
- 裸腿定义为两端有符号 XMR 数量之和非零，按数量变化分段，记录裸露名义额和持续时长。净额含所有失败批次和修复支出。闭环须有等量配对入场并实际平完。按最终平仓 UTC 小时归集，最大回撤同时检查已结现金和可同量退出估值。任何账户实盘资格均不从模拟结果推断。
