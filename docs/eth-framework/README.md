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

## 使用边界

- [筛选结果](candidates.md) 与 [项目清单](../GATEX_WORK_PLAN.md) 记录标的决定。这里只为 Binance × Hyperliquid 提供双腿执行入口。Aster 单独做行情筛选。
- `demo` 和 `replay` 从空状态启动。`replay DB FILE [CONFIG]` 按接收时间和序号读取录盘 NDJSON，乱序时中止。输入含连接、汇率、两腿行情和实际资金费结算。到达时点先于同毫秒的新报价，样本末尾未到达的订单保留为未决。
- `shadow DB SECONDS [CONFIG]` 接收 1 至 86,400 秒的公开行情，使用 CrossEx 一档、20 档和 Gate 现货汇率。断线清空报价。公开行情入口未接入原生资金费结算，跨结算时完整净额待核。该入口保存执行账本，原始行情录制使用项目录盘器。
- 共享信号规则见 [A2](../GATEX_WORK_PLAN.md#重放规则)。A 阶段独立计算同步足量成交的经济性。B 阶段额外校验步长、最小名义额、预留和 IOC 保护价，普通模拟成交按限价记账，不模拟真实排队。B 阶段的成交数和收益可能不同于 A 阶段。示例使用 10 秒、500 ms、额外 1 bp，按双腿较大名义额预留 5 倍杠杆保证金及 10% 余量，保留 15% 账户缓冲。
- 每次运行使用独立 SQLite 文件，已存在账本拒绝再次执行。运行时持有独占锁。先保存意图再提交，回报超时按客户订单号查单，成交后核对挂单、每笔费用和两腿持仓。部分成交仅对冲已确认数量，修复只允许减仓。

## 停机和接管

公开行情命令到时自动停止，也可在前台按 Ctrl+C 或发送 `kill -TERM <进程号>`。停机不假设强制平仓成功。关闭后用 `status` 查看汇总，用 `ledger` 导出信号、到达报价、订单查询和成交。锁定时命令返回 2，运行异常时返回非零。

遇到锁定，保留原账本。依次核对 `pending`、`orders` 中的客户订单号和终态、`fills` 中交易号、两腿有符号数量、`intervals` 和保证金预留。对照 [故障验证](faults.md)。未知成交不能按零处理。重启仅允许查账，模拟网关的内存状态不跨进程保存。证据不足时保留待核，另用完整原始数据和新库离线重放。此流程不向真实账户发送撤单或减仓请求。

## 验证

```bash
node --test scripts/eth-*.test.mjs
npm test -w apps/backend
node scripts/gatex-eth.mjs status "$work/demo.db" | cmp - docs/eth-framework/example.json
python3 scripts/audit-eth-replay.py docs/eth-replay-20261201 | cmp - docs/eth-replay-20261201/README.md
python3 scripts/audit-eth-replay.py docs/eth-replay-20261204 | cmp - docs/eth-replay-20261204/README.md
```

2026-12-14 在空目录解包仓库文件，执行 `npm ci`、构建共享包和后端，使用 [6790969](https://github.com/weixb1818-cmyk/gate-crossex/tree/6790969) 的执行代码验证。Node.js 20.20.0、npm 10.8.2。21 项研究测试和 18 个文件中的 271 项后端测试通过。无参数返回 LOCKED，传入 live 被拒且未创建账本。内置示例、文件回放和重启查账与样例 JSON 逐字节一致。两窗已提交台账均可复算出各自的报告。完整行情及本次 Aster 录盘只保存在录盘机。
