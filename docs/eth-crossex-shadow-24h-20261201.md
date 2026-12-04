# ETH CrossEx 正式影子窗口报告

UTC 预登记窗口为 `2026-12-01T05:05:00Z` 至 `2026-12-02T05:05:00Z`，共 24 小时。
录盘机记录开窗于 `2026-12-01T05:05:00.015Z`、收窗写盘完成于 `2026-12-02T05:05:00.005Z`。
清单及回放核对一致，共 7,585,362 条事件。采集版本为 `46fc50170e43eb590f52dfa45c9a2e0a4851d17d`。

## 口径

ETH 等量双腿各 0.500，使用 Binance 与 Hyperliquid 的 CrossEx `order_book_20`。开仓毛价差 2 bps、估算净收益大于零、退出价差 0 bps，入场估算退出缓冲 1 bps。开平仓分别按 100 ms 单程延迟模拟，名义预算为 2,000 USDT，估算杠杆 5 倍。两腿 Taker 均按公开 VIP 0 的 5 bps，借款成本暂估零，账户净额待核，实盘开仓额度为零。双腿同代深度和公开现货汇率均可用时才计入有效覆盖。资金费用使用录盘中的原生结算记录。

## Hyperliquid 源时间年龄

在 CrossEx 快照收到时计算接收时间减去源时间，单位为毫秒。

| 快照数 | 最小 | P50 | P90 | P95 | P99 | 最大 | 5 秒内 | 10 秒内 | 15 秒内 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 7011 | 196 | 287 | 367 | 419 | 561 | 12497 | 7007 | 7009 | 7011 |

## 三档结果

| HL 年龄上限 | 双腿有效覆盖 | 独立入场信号 | 拒绝事件 | 闭环 | 已实现净额 USDT | 期末仓位 | 未估值仓位 | 期末可平估值 USDT | 在途 | 完整净额 USDT |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5 | 32912.201 秒（38.09%） | 15 | 798141 | 13 | 5.188327 | 1 | 1 | — | 0 | — |
| 10 | 67911.751 秒（78.6%） | 39 | 683067 | 38 | 9.878374 | 0 | 0 | 0 | 0 | 9.878374 |
| 15 | 86386.529 秒（99.98%） | 47 | 650964 | 47 | 11.812745 | 0 | 0 | 0 | 0 | 11.812745 |

连续通过入场门槛的同方向报价归为一个信号。拒绝按回放事件计数。未估值仓位存在或没有有效覆盖时，完整净额留空。

| HL 年龄上限 | 手续费 USDT | 资金费净额 USDT |
| ---: | ---: | ---: |
| 5 | 21.906171 | 0.01415 |
| 10 | 64.318652 | 0.040327 |
| 15 | 79.541963 | 0.040392 |

## 拒绝原因

| 原因代码 | 5 秒 | 10 秒 | 15 秒 |
| --- | ---: | ---: | ---: |
| `BN_CROSSEX_WAITING_FOR_SNAPSHOT` | 1 | 1 | 2 |
| `BOTH_BN_CROSSEX_DISCONNECTED_HL_CROSSEX_DISCONNECTED` | 5 | 5 | 5 |
| `BOTH_BN_CROSSEX_FX_UNAVAILABLE_HL_CROSSEX_FX_UNAVAILABLE` | 14 | 14 | 14 |
| `BOTH_BN_CROSSEX_FX_UNAVAILABLE_HL_CROSSEX_WAITING_FOR_SNAPSHOT` | 1 | 1 | 1 |
| `BOTH_BN_CROSSEX_WAITING_FOR_SNAPSHOT_HL_CROSSEX_WAITING_FOR_SNAPSHOT` | 6 | 6 | 6 |
| `BOTH_BN_CROSSEX_WAITING_FOR_SNAPSHOT_HL_STALE_BOOK_SOURCE_OR_RECV` | 1 | 1 | 0 |
| `EXEC_INVALID_HL_STALE_BOOK_SOURCE_OR_RECV` | 1 | 1 | 0 |
| `HL_CROSSEX_WAITING_FOR_SNAPSHOT` | 3 | 3 | 3 |
| `HL_STALE_BOOK_SOURCE_OR_RECV` | 516945 | 178652 | 59 |
| `NET_EDGE_NOT_POSITIVE` | 281164 | 504383 | 650874 |

## 期末敞口

- 5 秒档 `vwap_taker_v2-100ms-30331`，做多 BINANCE、做空 HYPERLIQUID，双腿各 0.500 ETH，可平估值 — USDT。
- 10 秒档期末无持仓。
- 15 秒档期末无持仓。

## 复核材料

仓库提供 [逐笔影子台账](./phase2-eth-shadow-24h-20261201/shadow-trades.ndjson) 和 [三档机器可读结果](./phase2-eth-shadow-24h-20261201/shadow-report.json)。台账共 99 行，包含三个报价年龄档的 98 笔闭环与 1 笔期末未估值仓位。各档闭环笔数、期末仓位数和已实现净额已逐笔核对，两个文件的 SHA-256 均与下表一致。

本机保留原始行情 6,814,465,813 字节、清单、1,439 条每分钟健康记录、机器可读分档结果和逐笔影子台账。
健康记录覆盖 `2026-12-01T05:06:00.328Z` 至 `2026-12-02T05:04:00.599Z`。

| 本机文件 | SHA-256 |
| --- | --- |
| `events.ndjson` | `b3931e257d49b328fe3996104c853a761a81ab9e33137b391c5b258a8dd3a8cd` |
| `manifest.json` | `8824129e00573d62f1bed9ebba84a274e203efaad6c05d38bcb669ab84e400a9` |
| `recorder.log` | `8308cbe9ce76f340199a2b08de449aa3c9b7dc9b03113b4c96ecea71487d3c7a` |
| `fee-snapshot.json` | `f502799dde5400430811fe283f9b2c21cf482f221d98cb7ccd8e9220cd91b9bb` |
| `shadow-report.json` | `4860577d7e2d3b120ff0a3b06349add5e52c1481759c7541f46256254e81bf94` |
| `shadow-trades.ndjson` | `6abaa5db31a9e461b1be096320ceca14403129ecfff32ad7905db05399dd28f5` |

下一轮由项目组复审后决定。覆盖充分且扣费后仍有可验证余量时，再用同参数做独立窗口验证。若主要缺口为过期报价或深度不足，先定向补证。覆盖充分且成本已耗尽收益时，收口当前 ETH 组合，再评估备选场所。
