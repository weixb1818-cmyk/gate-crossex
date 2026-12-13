# Gatex ETH 固定对影子执行

在仓库根目录使用 Node.js 20.19 以上的 20.x 和 npm。此入口只实例化模拟网关。无参数默认锁定，无实盘命令，无需账户密钥。模拟上限每腿 1,000 USDT、全对 2,000 USDT，实盘上限 0。交易规则样例见 [config.json](config.json)，公开行情模式每次刷新两腿合约规则。

```bash
npm ci
npm run build:packages
npm run build -w apps/backend
node scripts/gatex-eth.mjs
work=$(mktemp -d)
node scripts/gatex-eth.mjs demo "$work/demo.db"
node scripts/gatex-eth.mjs status "$work/demo.db"
node scripts/gatex-eth.mjs ledger "$work/demo.db"
node scripts/gatex-eth.mjs replay "$work/replay.db" docs/eth-framework/example.ndjson
node scripts/gatex-eth.mjs shadow "$work/public.db" 60
```

[合成行情](example.ndjson) 与内置示例使用相同数据。[预期输出](example.json) 为 4 笔保护限价 IOC，模拟同一时刻双腿依次成交，裸腿时长在该模型中为 0 ms。两腿平仓只减仓，数量和预留归零。逐腿对账如下，单位 USDT。

| 场所 | 平仓损益 | 资金费现金流 | 手续费 | 额外摩擦 |
| --- | ---: | ---: | ---: | ---: |
| Binance | −0.005 | −0.085 | 0.8499975 | 0.1699995 |
| Hyperliquid | 3.1 | 0.01705 | 0.85145 | 0.17029 |

合成净额 0.985313 仅供验证算术。成交按各自合约 FIFO 配对，在退出时折算原币损益。未平仓、缺结算、未决或锁定时完整模拟净额为空，账户净额始终待核。
