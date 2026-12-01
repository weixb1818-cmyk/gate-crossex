"""Validate a completed ETH shadow replay and produce its review report."""

import argparse
from collections import Counter, defaultdict
from hashlib import file_digest
from decimal import Decimal
from pathlib import Path
import json


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def sha256(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def number(value):
    return "—" if value is None else str(value)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def check_ledger(path, tiers, report):
    totals = defaultdict(Counter)
    seen = set()
    terminal = defaultdict(list)
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            age_tier, order_id = row["age_tier"], row["opportunity_id"]
            require(age_tier in tiers and (age_tier, order_id) not in seen, "Invalid or duplicate trade row")
            seen.add((age_tier, order_id))
            require(row["fee_source"] == "public_fee_schedule", "Trade has unexpected fee provenance")
            require(Decimal(row["actual_filled_qty"]) == Decimal("0.500"), "Trade has unexpected quantity")
            total = totals[age_tier]
            for field in ("fees_4leg_usd", "funding_net_usd", "roundtrip_net_pnl_usd", "mark_to_close_usd"):
                total[field] += Decimal(row.get(field) or "0")
            if row["is_open_at_end"]:
                terminal[age_tier].append(row)
                total["open_at_end_count"] += 1
                total["unvalued_open_count"] += int(Decimal(row["unvalued_qty"]) > 0)
            else:
                total["completed_roundtrips"] += 1
    in_flight = Counter(row["age_tier"] for row in report["inFlightOrdersAtEnd"])
    unvalued = Counter(row["age_tier"] for row in report["unvaluedOpenPositions"])
    for age_tier, tier in tiers.items():
        total = totals[age_tier]
        for field in ("completed_roundtrips", "open_at_end_count", "unvalued_open_count"):
            require(total[field] == tier[field], f"{age_tier}: ledger disagrees on {field}")
        require(in_flight[age_tier] == tier["in_flight_at_end_count"], f"{age_tier}: in-flight count mismatch")
        require(unvalued[age_tier] == tier["unvalued_open_count"], f"{age_tier}: unvalued count mismatch")
        require(sum(tier["raw_reject_reasons"].values()) == tier["raw_reject_count"], f"{age_tier}: rejection count mismatch")
        for detail, summary in (
            ("roundtrip_net_pnl_usd", "realized_roundtrip_pnl_usd"),
            ("mark_to_close_usd", "mark_to_close_open_pnl_usd"),
            ("fees_4leg_usd", "total_fees_usd"),
            ("funding_net_usd", "total_funding_net_usd"),
        ):
            require(abs(total[detail] - Decimal(tier[summary])) <= Decimal("0.000001"),
                    f"{age_tier}: ledger disagrees on {summary}")
        net = Decimal(tier["realized_roundtrip_pnl_usd"]) + Decimal(tier["mark_to_close_open_pnl_usd"])
        require(net == Decimal(tier["net_including_valued_open_usdt"]), f"{age_tier}: net mismatch")
        full_net = tier["full_window_net_usdt"]
        require(full_net is None if tier["unvalued_open_count"] or not tier["coverage"]["valid_overlap_ms"]
                else full_net is not None and Decimal(full_net) == net, f"{age_tier}: complete net mismatch")
    return terminal


def build_report(directory):
    capture = read_json(directory / "manifest.json")
    report = read_json(directory / "shadow-report.json")
    ages = report["hyperliquidSnapshotSourceAge"]
    tiers = {tier["age_tier"]: tier for tier in report["tiers"]}
    require(list(tiers) == [f"hl_{seconds * 1000}ms_bn_15000ms" for seconds in (5, 10, 15)],
            "Report must contain the three registered age tiers")
    require(report["eventCount"] == capture["totalEvents"] == sum(capture["countsByType"].values()),
            "Capture counts and replay counts differ")
    require(report["recordedStartUtc"] == capture["startedAtIso"]
            and report["recorderStoppedUtc"] == capture["endedAtIso"], "Capture timestamps and replay timestamps differ")
    require(report["simulated"] and report["liveOpenNotionalCapUsd"] == "0" and report["accountNetUsdt"] is None,
            "Expected shadow-only output with account net pending")
    config = report["config"]
    require(config["delaysMs"] == [100] and config["entryBpsList"] == ["2"]
            and config["plannedQtyEth"] == "0.500" and config["takeProfitBps"] == "0"
            and config["scenarioExitDepthBufferBps"] == "1" and config["minNetEntryBps"] == "0",
            "Replay parameters differ from preregistration")
    fees = config["fees"]
    require(fees["source"] == "public_fee_schedule"
            and fees["binanceTakerFeeRate"] == fees["hyperliquidTakerFeeRate"] == "0.0005",
            "Replay fee rates differ from preregistration")
    coverage = [tier["coverage"]["valid_overlap_ms"] for tier in tiers.values()]
    require(0 <= coverage[0] <= coverage[1] <= coverage[2] <= 86_400_000
            and all(tier["coverage"]["total_window_ms"] == 86_400_000 for tier in tiers.values()),
            "Coverage disagrees with the 24-hour registered window")
    terminal = check_ledger(directory / "shadow-trades.ndjson", tiers, report)
    raw = directory / "events.ndjson"
    log = directory / "recorder.log"
    health = []
    with log.open(encoding="utf-8") as stream:
        for line in stream:
            if line.startswith('{"type":"recorder_health",'):
                health.append(json.loads(line))
    capture_commit = (directory / "capture-commit.txt").read_text().strip()
    lines = [
        "# ETH CrossEx 正式影子窗口报告",
        "",
        f"UTC 预登记窗口为 `{report['startUtc']}` 至 `{report['endUtc']}`，共 24 小时。",
        f"录盘机记录开窗于 `{capture['startedAtIso']}`、收窗写盘完成于 `{capture['endedAtIso']}`。",
        f"清单及回放核对一致，共 {report['eventCount']:,} 条事件。采集版本为 `{capture_commit}`。",
        "",
        "## 口径",
        "",
        "ETH 等量双腿各 0.500，使用 Binance 与 Hyperliquid 的 CrossEx `order_book_20`。"
        "开仓毛价差 2 bps、估算净收益大于零、退出价差 0 bps，入场估算退出缓冲 1 bps。"
        "开平仓分别按 100 ms 单程延迟模拟，名义预算为 2,000 USDT，估算杠杆 5 倍。"
        "两腿 Taker 均按公开 VIP 0 的 5 bps，借款成本暂估零，账户净额待核，实盘开仓额度为零。"
        "双腿同代深度和公开现货汇率均可用时才计入有效覆盖。资金费用使用录盘中的原生结算记录。",
        "",
        "## Hyperliquid 源时间年龄",
        "",
        "在 CrossEx 快照收到时计算接收时间减去源时间，单位为毫秒。",
        "",
        "| 快照数 | 最小 | P50 | P90 | P95 | P99 | 最大 | 5 秒内 | 10 秒内 | 15 秒内 |",
        "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        "| " + " | ".join(number(ages[key]) for key in
                           ("count", "minMs", "p50Ms", "p90Ms", "p95Ms", "p99Ms", "maxMs",
                            "within5s", "within10s", "within15s")) + " |",
        "",
        "## 三档结果",
        "",
        "| HL 年龄上限 | 双腿有效覆盖 | 独立入场信号 | 拒绝事件 | 闭环 | 已实现净额 USDT | 期末仓位 | "
        "未估值仓位 | 期末可平估值 USDT | 在途 | 完整净额 USDT |",
        "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for tier in tiers.values():
        cv = tier["coverage"]
        row = [cv["hl_max_source_age_ms"] // 1000,
               f"{cv['valid_overlap_ms'] / 1000:.3f} 秒（{cv['overlap_ratio_pct']}%）",
               tier["independent_entry_signals"], tier["raw_reject_count"], tier["completed_roundtrips"],
               tier["realized_roundtrip_pnl_usd"], tier["open_at_end_count"], tier["unvalued_open_count"],
               tier["mark_to_close_open_pnl_usd"] if tier["open_at_end_count"] > tier["unvalued_open_count"]
               else "—" if tier["unvalued_open_count"] else "0", tier["in_flight_at_end_count"],
               tier["full_window_net_usdt"]]
        lines.append("| " + " | ".join(map(number, row)) + " |")
    lines += [
        "",
        "连续通过入场门槛的同方向报价归为一个信号。拒绝按回放事件计数。"
        "未估值仓位存在或没有有效覆盖时，完整净额留空。",
        "",
        "| HL 年龄上限 | 手续费 USDT | 资金费净额 USDT |",
        "| ---: | ---: | ---: |",
    ]
    for tier in tiers.values():
        lines.append(f"| {tier['coverage']['hl_max_source_age_ms'] // 1000} | "
                     f"{tier['total_fees_usd']} | {tier['total_funding_net_usd']} |")
    reasons = sorted({reason for tier in tiers.values() for reason in tier["raw_reject_reasons"]})
    lines += ["", "## 拒绝原因", "", "| 原因代码 | 5 秒 | 10 秒 | 15 秒 |", "| --- | ---: | ---: | ---: |"]
    for reason in reasons:
        lines.append(f"| `{reason}` | " + " | ".join(
            str(tier["raw_reject_reasons"].get(reason, 0)) for tier in tiers.values()) + " |")
    if not reasons:
        lines.append("| 无 | 0 | 0 | 0 |")
    lines += ["", "## 期末敞口", ""]
    for age_tier, tier in tiers.items():
        label = tier["coverage"]["hl_max_source_age_ms"] // 1000
        rows = terminal[age_tier]
        if rows:
            for row in rows:
                lines.append(f"- {label} 秒档 `{row['opportunity_id']}`，做多 {row['long_venue']}、"
                             f"做空 {row['short_venue']}，双腿各 {row['actual_filled_qty']} ETH，"
                             f"可平估值 {number(row['mark_to_close_usd'])} USDT。")
        else:
            lines.append(f"- {label} 秒档期末无持仓。")
        for pending in report["inFlightOrdersAtEnd"]:
            if pending["age_tier"] == age_tier:
                lines.append(f"- {label} 秒档在途 `{pending['opportunity_id']}`（{pending['kind']}）。")
    lines += [
        "",
        "## 复核材料",
        "",
        f"本机保留原始行情 {raw.stat().st_size:,} 字节、清单、{len(health):,} 条每分钟健康记录、"
        "机器可读分档结果和逐笔影子台账。",
    ]
    if health:
        lines.append(f"健康记录覆盖 `{health[0]['observedAt']}` 至 `{health[-1]['observedAt']}`。")
    lines += [
        "",
        "| 本机文件 | SHA-256 |",
        "| --- | --- |",
    ]
    for filename in ("events.ndjson", "manifest.json", "recorder.log", "fee-snapshot.json",
                     "shadow-report.json", "shadow-trades.ndjson"):
        lines.append(f"| `{filename}` | `{sha256(directory / filename)}` |")
    lines += [
        "",
        "下一轮由项目组复审后决定。覆盖充分且扣费后仍有可验证余量时，再用同参数做独立窗口验证。"
        "若主要缺口为过期报价或深度不足，先定向补证。覆盖充分且成本已耗尽收益时，"
        "收口当前 ETH 组合，再评估备选场所。",
        "",
    ]
    return "\n".join(lines)


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("capture_directory", type=Path)
parser.add_argument("output_markdown", type=Path)
args = parser.parse_args()
content = build_report(args.capture_directory)
temp = args.output_markdown.with_suffix(".md.tmp")
temp.write_text(content, encoding="utf-8")
temp.replace(args.output_markdown)
