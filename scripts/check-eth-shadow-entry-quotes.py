"""Compare the published 15 s / 100 ms closed trades with pre-decision CrossEx tickers."""

import argparse
from bisect import bisect_right
from collections import Counter
from decimal import Decimal
import hashlib
import json
from pathlib import Path


SYMBOLS = {"BINANCE_FUTURE_ETH_USDT", "HYPERLIQUID_FUTURE_ETH_USDC"}
MAX_AGE_MS = 2000


def read_events(path, times):
    # The phase1 recorder writes compact NDJSON. Retain relevant ticks around
    # decisions plus all connection and FX events, then order by receipt.
    events = []
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for line in stream:
            digest.update(line)
            if not any(marker in line for marker in (b'"channel":"ticker"', b'"type":"conn_event"', b'"type":"fx_rate"')):
                continue
            event = json.loads(line)
            if event["type"] == "cx_raw":
                if event.get("symbol") not in SYMBOLS or event.get("channel") != "ticker":
                    continue
                received = event["recvTs"]
                idx = bisect_right(times, received)
                if idx == len(times) or times[idx] - received > MAX_AGE_MS:
                    continue
            elif event["type"] == "conn_event" and event["venue"] != "CROSSEX":
                continue
            events.append(event)
    events.sort(key=lambda event: (event["recvTs"], event["recvSeq"]))
    return events, digest.hexdigest()


def check_entry(row, quotes, fx):
    ts = row["trigger_ts"]
    if not fx or fx["source"] == "parity_fallback" or Decimal(fx["rate"]) <= 0 or ts - fx["recvTs"] > 60_000:
        return "missing_fx"
    quantity = Decimal(row["planned_qty"])
    prices = []
    for side, symbol in (("buy", row["long_symbol"]), ("sell", row["short_symbol"])):
        event = quotes.get(symbol)
        if not event or ts - event["recvTs"] > MAX_AGE_MS:
            return "missing_or_stale"
        tick = event["payload"]
        if not isinstance(tick.get("ts"), int) or not 0 <= ts - tick["ts"] <= MAX_AGE_MS:
            return "missing_or_stale"
        bid, ask = Decimal(tick.get("bp") or 0), Decimal(tick.get("ap") or 0)
        size = Decimal(tick.get("as" if side == "buy" else "bs") or 0)
        if not 0 < bid < ask:
            return "invalid_quote"
        if size < quantity:
            return "insufficient_size"
        rate = Decimal(fx["rate"]) if symbol == "HYPERLIQUID_FUTURE_ETH_USDC" else Decimal(1)
        prices.append((ask if side == "buy" else bid) * rate)
    buy, sell = prices
    gross = (sell - buy) * quantity
    fees = (sell + buy) * quantity * Decimal("0.0005") * 2
    buffer = buy * quantity * Decimal("0.0001")
    passes = (sell - buy) * 10_000 >= buy * 2 and gross > fees + buffer
    return "passes" if passes else "below_entry_threshold"


def audit(events_path, ledger_path):
    with ledger_path.open() as stream:
        trades = sorted((row for row in map(json.loads, stream)
                         if row["age_tier"] == "hl_15000ms_bn_15000ms" and row["delay_ms"] == 100
                         and row["strategy_version"] == "vwap_taker_v2" and not row["is_open_at_end"]),
                        key=lambda row: row["trigger_ts"])
    events, digest = read_events(events_path, [row["trigger_ts"] for row in trades])
    quotes = {}
    generation, fx, idx = None, None, 0
    counts = Counter()
    turnover = Decimal(0)
    closed_net = Decimal(0)
    for row in trades:
        if ({row["long_symbol"], row["short_symbol"]} != SYMBOLS or Decimal(row["planned_qty"]) != Decimal("0.5")
                or row["entry_bps_threshold"] != "2" or row["fee_source"] != "public_fee_schedule"):
            raise ValueError("Ledger does not match the published ETH main scenario")
        closed_net += Decimal(row["roundtrip_net_pnl_usd"])
        for key in ("entry_long_fill", "entry_short_fill", "exit_long_fill", "exit_short_fill"):
            fill = row[key]
            if Decimal(fill["feeRate"]) != Decimal("0.0005"):
                raise ValueError("Unexpected fee rate")
            turnover += Decimal(fill["qtyEth"]) * Decimal(fill["avgPriceUsdt"])
        while idx < len(events) and events[idx]["recvTs"] < row["trigger_ts"]:
            event = events[idx]
            idx += 1
            if event["type"] == "conn_event":
                if event["status"] == "open":
                    generation = event["connGen"]
                    quotes.clear()
                elif event["connGen"] == generation:
                    generation = None
                    quotes.clear()
            elif event["type"] == "fx_rate":
                fx = event
            elif event["connGen"] == generation:
                quotes[event["symbol"]] = event
        counts[check_entry(row, quotes, fx)] += 1
    return {"events_sha256": digest, "closed": len(trades), "entry_checks": dict(counts),
            "closed_net_usdt": str(closed_net), "four_fill_turnover_usdt": str(turnover),
            "fixed_trades_net_extra_1bp_per_fill_usdt": str(closed_net - turnover / 10_000),
            "break_even_extra_bps_per_fill": str(closed_net * 10_000 / turnover) if turnover else None}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("events", type=Path)
    parser.add_argument("ledger", type=Path)
    args = parser.parse_args()
    print(json.dumps(audit(args.events, args.ledger), indent=2))
