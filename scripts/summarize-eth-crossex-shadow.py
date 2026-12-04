"""Validate a completed ETH shadow replay and produce its review report."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime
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


def scenario(row):
    return row["age_tier"], row["delay_ms"]


def check_independent(tier, closed_rows, report):
    closed = [Decimal(row["roundtrip_net_pnl_usd"]) for row in closed_rows]
    best = max(closed, default=None)
    best_reported = tier["best_closed_net_usdt"]
    require(best_reported is None if best is None else Decimal(best_reported) == best,
            "Best closed trade disagrees with ledger")
    ex_best = tier["realized_closed_net_ex_best_usdt"]
    require(ex_best is None if best is None else Decimal(ex_best) == sum(closed) - best,
            "Closed net excluding best trade disagrees with ledger")
    require(Decimal(tier["realized_closed_contract_spread_pnl_usdt"])
            == sum(Decimal(row["contract_spread_pnl_usd"]) for row in closed_rows),
            "Closed contract spread PnL disagrees with ledger")

    hourly_nets = Counter()
    band_nets, band_counts = Counter(), Counter()
    for row, net in zip(closed_rows, closed, strict=True):
        hour = row["exit_exec_arrival_ts"] // 3_600_000
        hourly_nets[hour] += net
        fills = [row[key] for key in ("entry_long_fill", "entry_short_fill", "exit_long_fill", "exit_short_fill")]
        ages = [fill["execTs"] - fill["bookSourceTs"] for fill in fills if fill["venue"] == "HYPERLIQUID"]
        require(len(ages) == 2 and -2000 <= min(ages) <= max(ages) <= tier["coverage"]["hl_max_source_age_ms"],
                "Hyperliquid fill source time outside the registered tolerance")
        band = "<=5s" if max(ages) <= 5000 else "(5,10]s" if max(ages) <= 10000 else "(10,15]s"
        band_nets[band] += net
        band_counts[band] += 1
    bands = tier["hyperliquid_fill_age_bands"]
    require([bucket["band"] for bucket in bands] == ["<=5s", "(5,10]s", "(10,15]s"],
            "Unexpected Hyperliquid source-age bands")
    for bucket in bands:
        band = bucket["band"]
        require(bucket["closed"] == band_counts[band]
                and Decimal(bucket["realized_closed_net_usdt"]) == band_nets[band],
                "Source-age band disagrees with ledger")

    cursor = int(datetime.fromisoformat(report["startUtc"]).timestamp() * 1000)
    end = int(datetime.fromisoformat(report["endUtc"]).timestamp() * 1000)
    for bucket in tier["hourly"]:
        start = int(datetime.fromisoformat(bucket["start_utc"]).timestamp() * 1000)
        stop = int(datetime.fromisoformat(bucket["end_utc"]).timestamp() * 1000)
        require(start == cursor and start < stop == min(end, (start // 3_600_000 + 1) * 3_600_000)
                and bucket["window_ms"] == stop - start
                and 0 <= bucket["valid_overlap_ms"] <= bucket["window_ms"],
                "Invalid hourly coverage bucket")
        require(Decimal(bucket["realized_closed_net_usdt"]) == hourly_nets.pop(start // 3_600_000, 0),
                "Hourly closed net disagrees with ledger")
        cursor = stop
    require(cursor == end and not hourly_nets
            and sum(bucket["valid_overlap_ms"] for bucket in tier["hourly"]) == tier["coverage"]["valid_overlap_ms"],
            "Hourly buckets do not reconcile to the registered window")


def check_ledger(path, tiers, report):
    totals = defaultdict(Counter)
    seen = set()
    terminal = defaultdict(list)
    closed = defaultdict(list)
    with path.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            key, order_id = scenario(row), row["opportunity_id"]
            require(key in tiers and (key, order_id) not in seen, "Invalid or duplicate trade row")
            seen.add((key, order_id))
            require(row["fee_source"] == "public_fee_schedule", "Trade has unexpected fee provenance")
            require(Decimal(row["actual_filled_qty"]) == Decimal("0.500"), "Trade has unexpected quantity")
            total = totals[key]
            for field in ("fees_4leg_usd", "funding_net_usd", "roundtrip_net_pnl_usd", "mark_to_close_usd"):
                total[field] += Decimal(row.get(field) or "0")
            if row["is_open_at_end"]:
                terminal[key].append(row)
                total["open_at_end_count"] += 1
                total["unvalued_open_count"] += int(Decimal(row["unvalued_qty"]) > 0)
            else:
                total["completed_roundtrips"] += 1
                if report.get("independentWindow"):
                    closed[key].append(row)
    in_flight = Counter(scenario(row) for row in report["inFlightOrdersAtEnd"])
    unvalued = Counter(scenario(row) for row in report["unvaluedOpenPositions"])
    require((in_flight.keys() | unvalued.keys()) <= tiers.keys(), "Unexpected terminal scenario")
    for key, tier in tiers.items():
        total = totals[key]
        for field in ("completed_roundtrips", "open_at_end_count", "unvalued_open_count"):
            require(total[field] == tier[field], f"{key}: ledger disagrees on {field}")
        require(in_flight[key] == tier["in_flight_at_end_count"], f"{key}: in-flight count mismatch")
        require(unvalued[key] == tier["unvalued_open_count"], f"{key}: unvalued count mismatch")
        require(sum(tier["raw_reject_reasons"].values()) == tier["raw_reject_count"], f"{key}: rejection count mismatch")
        for detail, summary in (
            ("roundtrip_net_pnl_usd", "realized_roundtrip_pnl_usd"),
            ("mark_to_close_usd", "mark_to_close_open_pnl_usd"),
            ("fees_4leg_usd", "total_fees_usd"),
            ("funding_net_usd", "total_funding_net_usd"),
        ):
            require(abs(total[detail] - Decimal(tier[summary])) <= Decimal("0.000001"),
                    f"{key}: ledger disagrees on {summary}")
        net = Decimal(tier["realized_roundtrip_pnl_usd"]) + Decimal(tier["mark_to_close_open_pnl_usd"])
        require(net == Decimal(tier["net_including_valued_open_usdt"]), f"{key}: net mismatch")
        full_net = tier["full_window_net_usdt"]
        require(full_net is None if tier["unvalued_open_count"] or not tier["coverage"]["valid_overlap_ms"]
                else full_net is not None and Decimal(full_net) == net, f"{key}: complete net mismatch")
        if report.get("independentWindow"):
            check_independent(tier, closed[key], report)
    return terminal


def independent_tables(tiers, labels):
    lines = [
        "", "## 闭环净额与最佳单笔敏感性", "",
        "| 情景 | 合约价差毛盈亏 USDT | 最佳单笔已平净额 USDT | 剔除最佳后已平净额 USDT |",
        "| --- | ---: | ---: | ---: |",
    ]
    for label, tier in zip(labels, tiers.values(), strict=True):
        lines.append(f"| {label} | {tier['realized_closed_contract_spread_pnl_usdt']} | "
                     f"{number(tier['best_closed_net_usdt'])} | {number(tier['realized_closed_net_ex_best_usdt'])} |")
    lines += [
        "", "## Hyperliquid 较旧快照的闭环贡献", "",
        "按每笔 Hyperliquid 开平两次成交源时间年龄的较大值归档。单元格为闭环笔数及已平净额 USDT。",
        "", "| 情景 | ≤5 秒 | (5,10] 秒 | (10,15] 秒 |", "| --- | ---: | ---: | ---: |",
    ]
    for label, tier in zip(labels, tiers.values(), strict=True):
        cells = [f"{bucket['closed']} 笔 / {bucket['realized_closed_net_usdt']}"
                 for bucket in tier["hyperliquid_fill_age_bands"]]
        lines.append(f"| {label} | " + " | ".join(cells) + " |")

    baseline_hours = [tier["hourly"] for tier in tiers.values() if tier["delay_ms"] == 100]
    lines += [
        "", "## 分小时有效覆盖", "",
        "| UTC 时段 | 时段长度 秒 | 5 秒档覆盖 | 10 秒档覆盖 | 15 秒档覆盖 |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for buckets in zip(*baseline_hours, strict=True):
        hour = buckets[0]
        interval = f"{hour['start_utc'][5:16].replace('T', ' ')}–{hour['end_utc'][11:16]}"
        coverage = [f"{bucket['valid_overlap_ms'] / 1000:.3f} 秒"
                    f"（{bucket['valid_overlap_ms'] / bucket['window_ms']:.2%}）" for bucket in buckets]
        lines.append(f"| {interval} | {hour['window_ms'] / 1000:g} | " + " | ".join(coverage) + " |")

    lines += [
        "", "## 分小时已平净额 USDT", "",
        "交易归入平仓成交所在的 UTC 小时。",
        "", "| UTC 开始 | " + " | ".join(labels) + " |", "| --- |" + " ---: |" * len(tiers),
    ]
    for buckets in zip(*(tier["hourly"] for tier in tiers.values()), strict=True):
        utc = buckets[0]["start_utc"][5:16].replace("T", " ")
        amounts = [number(bucket["realized_closed_net_usdt"]) for bucket in buckets]
        lines.append(f"| {utc} | " + " | ".join(amounts) + " |")
    return lines


def build_report(directory):
    capture = read_json(directory / "manifest.json")
    report = read_json(directory / "shadow-report.json")
    ages = report["hyperliquidSnapshotSourceAge"]
    independent = report.get("independentWindow", False)
    delays = [100, 250, 500] if independent else [100]
    keys = [(f"hl_{seconds * 1000}ms_bn_15000ms", delay) for seconds in (5, 10, 15) for delay in delays]
    indexed_tiers = {scenario(tier): tier for tier in report["tiers"]}
    require(indexed_tiers.keys() == set(keys) and len(report["tiers"]) == len(keys),
            "Report must contain every registered age and latency scenario exactly once")
    tiers = {key: indexed_tiers[key] for key in keys}
    require(report["eventCount"] == capture["totalEvents"] == sum(capture["countsByType"].values()),
            "Capture counts and replay counts differ")
    require(report["recordedStartUtc"] == capture["startedAtIso"]
            and report["recorderStoppedUtc"] == capture["endedAtIso"], "Capture timestamps and replay timestamps differ")
    require(report["simulated"] and report["liveOpenNotionalCapUsd"] == "0" and report["accountNetUsdt"] is None,
            "Expected shadow-only output with account net pending")
    config = report["config"]
    require(config["delaysMs"] == delays and config["entryBpsList"] == ["2"]
            and config["plannedQtyEth"] == "0.500" and config["takeProfitBps"] == "0"
            and config["scenarioExitDepthBufferBps"] == "1" and config["minNetEntryBps"] == "0"
            and config["budgetUsdt"] == "2000" and config["assumedLeverage"] == "5"
            and config["hlMaxAgeMsList"] == [5000, 10000, 15000]
            and config["bnMaxRecvAgeMs"] == config["bnMaxSourceAgeMs"] == 15000
            and config["futureSourceToleranceMs"] == 2000,
            "Replay parameters differ from preregistration")
    fees = config["fees"]
    require(fees["source"] == "public_fee_schedule"
            and fees["binanceTakerFeeRate"] == fees["hyperliquidTakerFeeRate"] == "0.0005",
            "Replay fee rates differ from preregistration")
    coverage = [tiers[key]["coverage"]["valid_overlap_ms"] for key in keys if key[1] == 100]
    require(0 <= coverage[0] <= coverage[1] <= coverage[2] <= 86_400_000
            and all(tier["coverage"]["total_window_ms"] == 86_400_000
                    and tier["coverage"] == tiers[(key[0], 100)]["coverage"] for key, tier in tiers.items()),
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
        "# ETH CrossEx 独立影子窗口报告" if independent else "# ETH CrossEx 正式影子窗口报告",
        "",
        f"UTC 预登记窗口为 `{report['startUtc']}` 至 `{report['endUtc']}`，共 24 小时。",
        f"录盘机记录开窗于 `{capture['startedAtIso']}`、收窗写盘完成于 `{capture['endedAtIso']}`。",
        f"清单及回放核对一致，共 {report['eventCount']:,} 条事件。采集版本为 `{capture_commit}`。",
        "",
        "## 口径",
        "",
        "ETH 等量双腿各 0.500，使用 Binance 与 Hyperliquid 的 CrossEx `order_book_20`。"
        "开仓毛价差 2 bps、估算净收益大于零、退出价差 0 bps，入场估算退出缓冲 1 bps。"
        + ("开平仓均以 100 ms 单程为基线，并在同一录盘上模拟 250、500 ms。"
           if independent else "开平仓分别按 100 ms 单程延迟模拟，")
        + "名义预算为 2,000 USDT，估算杠杆 5 倍。"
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
        "## 报价年龄与延迟结果" if independent else "## 三档结果",
        "",
        "| HL 年龄上限 | " + ("单程延迟 ms | " if independent else "")
        + "双腿有效覆盖 | 独立入场信号 | 拒绝事件 | 闭环 | 已实现净额 USDT | 期末仓位 | "
        "未估值仓位 | 期末可平估值 USDT | 在途 | 完整净额 USDT |",
        "|" + " ---: |" * (12 if independent else 11),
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
        if independent:
            row.insert(1, tier["delay_ms"])
        lines.append("| " + " | ".join(map(number, row)) + " |")
    lines += [
        "",
        "连续通过入场门槛的同方向报价归为一个信号。拒绝按回放事件计数。"
        "未估值仓位存在或没有有效覆盖时，完整净额留空。",
        "",
        "| HL 年龄上限 | " + ("单程延迟 ms | " if independent else "")
        + "手续费 USDT | 资金费净额 USDT |",
        "|" + " ---: |" * (4 if independent else 3),
    ]
    for tier in tiers.values():
        delay_cell = f"{tier['delay_ms']} | " if independent else ""
        lines.append(f"| {tier['coverage']['hl_max_source_age_ms'] // 1000} | {delay_cell}"
                     f"{tier['total_fees_usd']} | {tier['total_funding_net_usd']} |")
    reasons = sorted({reason for tier in tiers.values() for reason in tier["raw_reject_reasons"]})
    labels = [f"{tier['coverage']['hl_max_source_age_ms'] // 1000} 秒"
              + (f" / {tier['delay_ms']} ms" if independent else "") for tier in tiers.values()]
    lines += ["", "## 拒绝原因", "", "| 原因代码 | " + " | ".join(labels) + " |",
              "| --- |" + " ---: |" * len(tiers)]
    for reason in reasons:
        lines.append(f"| `{reason}` | " + " | ".join(
            str(tier["raw_reject_reasons"].get(reason, 0)) for tier in tiers.values()) + " |")
    if not reasons:
        lines.append("| 无 |" + " 0 |" * len(tiers))
    lines += ["", "## 期末敞口", ""]
    for key, label in zip(tiers, labels, strict=True):
        rows = terminal[key]
        if rows:
            for row in rows:
                lines.append(f"- {label}档 `{row['opportunity_id']}`，做多 {row['long_venue']}、"
                             f"做空 {row['short_venue']}，双腿各 {row['actual_filled_qty']} ETH，"
                             f"可平估值 {number(row['mark_to_close_usd'])} USDT。")
        else:
            lines.append(f"- {label}档期末无持仓。")
        for position in report["unvaluedOpenPositions"]:
            if independent and scenario(position) == key:
                lines.append(f"- {label}档未估值 `{position['opportunity_id']}`，"
                             f"未估值数量 {position['unvalued_qty']} ETH，原因 `{position['reason']}`。")
        for pending in report["inFlightOrdersAtEnd"]:
            if scenario(pending) == key:
                lines.append(f"- {label}档在途 `{pending['opportunity_id']}`（{pending['kind']}）。")
    if independent:
        lines.extend(independent_tables(tiers, labels))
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
    if independent:
        stem = "eth-crossex-shadow-independent-" + report["startUtc"][:10].replace("-", "")
        lines += [
            "",
            f"[逐笔台账]({stem}-trades.ndjson) · [分档 JSON]({stem}.json)",
            "",
            "```bash",
            "npm run build -w apps/backend",
            f"capture=.local-data/phase1/{stem}",
            f"node scripts/report-eth-crossex-shadow.mjs \"$capture\" {report['startUtc']} {report['endUtc']} --independent",
            "python3 scripts/summarize-eth-crossex-shadow.py \"$capture\" \"$capture/formal-report.md\"",
            "```",
            "",
            "项目组按 §30.6 复审 100 ms 下 15 秒主档及 10 秒对照的正净额和剔除最佳单笔后的净额，"
            "并结合 250、500 ms 延迟和期末敞口决定后续验证范围。",
            "",
        ]
        return "\n".join(lines)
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
