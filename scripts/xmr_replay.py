"""Frozen XMR L2 replay. Offline only, no keys, wall clock or order submission."""

import gzip
import hashlib
import json
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import UTC, datetime
from decimal import ROUND_CEILING
from decimal import Decimal as D
from pathlib import Path

ROOT = Path("docs/gatex-discovery")
SOURCE = ROOT / "lighter"
DATA = ROOT / "xmr"
RAW = Path(".local-data/lighter-v1/L2/events.ndjson.gz")
VENUES = ("E", "L")
ZERO = D(0)
BPS = D("0.0001")
FEE = {"L": ZERO, "E": D("0.00035")}
STEP = {"L": D(".001"), "E": D(".01")}
HOUR = 3600000


def dump(value):
    return json.dumps(
        value, default=lambda x: format(x, "f"), separators=(",", ":"), allow_nan=False
    )


def tradable(v, q, limit):
    return (
        q >= D(".01")
        and not q % STEP[v]
        and limit > 0
        and not limit % STEP[v]
        and (v != "L" or limit * q >= 10)
    )


def sweep(levels, side, size, limit=None):
    amount = filled = ZERO
    worst = None
    for price, available in levels:
        if limit is not None and side * (price - limit) > 0:
            break
        part = min(available, size - filled)
        amount += price * part
        filled += part
        worst = price
        if filled == size:
            break
    return filled, amount, worst


class Market:
    def __init__(self):
        self.books = {}
        self.gen = Counter()
        self.fx = None

    def apply(self, e):
        t, seq, k, *a = e
        if k == "FX":
            self.fx = (t, seq, *a) if 0 < a[0] <= a[1] else None
        elif k == "-" and a[1] == "XMR":
            self.gen[a[0]] += 1
            self.books.pop(a[0], None)
        elif k in VENUES and a[0] == "XMR":
            _, source, bids, asks = a
            ok = bids and asks and bids[0][0] < asks[0][0]
            for levels, sign in [(bids, -1), (asks, 1)]:
                ok = ok and all(
                    p > 0 and q > 0 and (not i or sign * (p - levels[i - 1][0]) > 0)
                    for i, (p, q) in enumerate(levels)
                )
            if ok:
                self.books[k] = (t, seq, source, {-1: bids, 1: asks})
            else:
                self.books.pop(k, None)

    def fresh(self, v, t):
        b = self.books.get(v)
        return b and 0 < t - b[0] <= 2000 and 0 <= t - b[2] <= 2000

    def price(self, v, t, side, q):
        if not self.fresh(v, t):
            return None
        b = self.books[v]
        done, amount, limit = sweep(b[3][side], side, q)
        if done != q or not tradable(v, q, limit):
            return None
        return {
            "seq": b[1],
            "side": side,
            "size": q,
            "amount": amount,
            "limit": limit,
            "gen": self.gen[v],
        }

    def pair(self, t, long_sign, q):
        if not self.fx or not 0 < t - self.fx[0] <= 60000:
            return None
        offers = {}
        for v, side in [("L", long_sign), ("E", -long_sign)]:
            offers[v] = self.price(v, t, side, q)
            if not offers[v] or not self.price(v, t, -side, q):
                return None
        buy, sell = (
            offers[v]["amount"] for v in (("L", "E") if long_sign == 1 else ("E", "L"))
        )
        edge = 10000 * (min(sell / buy, sell * self.fx[2] / (buy * self.fx[3])) - 1)
        return offers, edge


def reserve(v, amount, extra):
    return (amount * (D("1.1") + 2 * (FEE[v] + extra))).quantize(
        D(".01"), rounding=ROUND_CEILING
    )


def funding(v, signed, record):
    if v == "L":
        x = record["L"]
        cash = signed * D(x["value"]) * {"long": -1, "short": 1}[x["direction"]]
        return cash, cash, cash
    factor = -signed * D(record["E"]["f"])
    main, a, b = (factor * D(record["E_mark_minute"][k]) for k in ["o", "l", "h"])
    return main, min(a, b), max(a, b)


def balances():
    return {v: ZERO for v in VENUES}


class Replay:
    def __init__(self, name, tape, triggers, settlements):
        self.name = name
        self.m = tape
        self.delay = (
            {"E": 100, "L": 400} if name == "baseCase" else {"E": 500, "L": 800}
        )
        self.extra = ZERO if name == "baseCase" else BPS
        self.thresh = 8 if name == "baseCase" else 12
        self.triggers = {row[0]: row for row in triggers}
        self.settle = {r["hour"]: r for r in settlements}
        self.pos, self.cash, self.basis = balances(), balances(), balances()
        self.peak_reserve, self.required = balances(), balances()
        self.active = None
        self.pending = {}
        self.lock = None
        self.rows = []
        self.intervals = []
        self.mtm_peak = self.mtm_dd = ZERO
        self.last_mark = None
        self.missing_marks = 0
        self.seen = set()
        self.last_try = {}
        self.unpriced_exit = 0

    def send(self, t, v, quote, kind):
        assert v not in self.pending
        if kind != "open":
            assert self.pos[v] * quote["side"] <= -quote["size"]
        o = dict(
            quote,
            venue=v,
            action=kind,
            reduceOnly=kind != "open",
            decision=t,
            arrival=t + self.delay[v],
            orderId=f"{self.name}-{self.active['id']}-{len(self.active['orders'])}",
        )
        self.active["orders"].append(o)
        self.pending[v] = o
        if kind != "open":
            self.last_try[v] = quote["seq"]

    def enter(self, t, trigger):
        _, side, q, lseq, eseq, fxseq = trigger
        q = D(str(q))
        r = {
            "id": len(self.rows) + 1,
            "t": t,
            "side": side,
            "size": q,
            "seq": [lseq, eseq, fxseq],
            "status": "decision",
            "orders": [],
            "funding": [],
        }
        self.rows.append(r)
        if self.lock or self.active:
            r["status"] = "locked" if self.lock else "busy"
            return
        sign = 1 if side == 0 else -1
        pair = self.m.pair(t, sign, q)
        if not pair or pair[1] <= self.thresh:
            r["status"] = "validation"
            return
        quotes, edge = pair
        assert [quotes["L"]["seq"], quotes["E"]["seq"], self.m.fx[1]] == r["seq"]
        reserves = {
            v: reserve(v, q * o["limit"], self.extra) for v, o in quotes.items()
        }
        r.update(edgeBp=edge, reserve=reserves)
        if any(120 + self.cash[v] < reserves[v] for v in VENUES):
            r["status"] = "margin"
            return
        self.active = r
        r["status"] = "opening"
        for v in VENUES:
            self.required[v] = max(self.required[v], reserves[v] - self.cash[v])
            self.peak_reserve[v] = max(self.peak_reserve[v], reserves[v])
            self.send(t, v, quotes[v], "open")

    def confirm(self, o, t, filled, amount, seq, queried=False):
        if o["orderId"] in self.seen:
            return
        v = o["venue"]
        assert t == o["arrival"] and self.pending[v] is o and 0 <= filled <= o["size"]
        assert not filled or (
            amount > 0 and o["side"] * (amount - o["limit"] * filled) <= 0
        )
        self.seen.add(o["orderId"])
        del self.pending[v]
        fee = amount * FEE[v]
        extra = amount * self.extra
        o.update(
            fillSeq=seq,
            filled=filled,
            amount=amount,
            fee=fee,
            extra=extra,
            queried=queried,
            state="filled"
            if filled == o["size"]
            else "partial"
            if filled
            else "cancelled",
        )
        if not filled:
            return
        before = sum(self.pos.values())
        pnl = ZERO
        if o["reduceOnly"]:
            assert self.pos[v] * o["side"] <= -filled
            release = (
                self.basis[v]
                if abs(self.pos[v]) == filled
                else self.basis[v] * filled / abs(self.pos[v])
            )
            pnl = (release - amount) * o["side"]
            self.basis[v] -= release
        else:
            assert not self.pos[v]
            self.basis[v] = amount
        o["pnl"] = pnl
        self.pos[v] += o["side"] * filled
        self.cash[v] += pnl - fee - extra
        after = sum(self.pos.values())
        if before:
            self.intervals[-1]["end"] = t
        if after:
            self.intervals.append(
                {
                    "batch": self.active["id"],
                    "start": t,
                    "end": None,
                    "qty": after,
                    "notional": abs(after) * amount / filled,
                }
            )

    def arrive(self, t, v, timeout=False, answer=True):
        o = self.pending[v]
        if timeout:
            o["query"] = o["orderId"]
        if not answer or not self.m.fresh(v, t) or self.m.gen[v] != o["gen"]:
            self.lock = "unknown_order"
            o.update(state="unknown", query=o["orderId"])
            return
        b = self.m.books[v]
        filled, amount, _ = sweep(b[3][o["side"]], o["side"], o["size"], o["limit"])
        self.confirm(o, t, filled, amount, b[1], timeout)

    def finish(self, t):
        r = self.active
        assert not any(self.pos.values()) and not self.pending
        r["end"] = t
        if "pairedAt" in r:
            r["status"] = "closed"
        elif any(o.get("filled") for o in r["orders"]):
            r["status"] = "repaired_entry"
        else:
            r["status"] = "no_fill"
        self.active = None
        self.last_try = {}

    def progress(self, t):
        r = self.active
        if not r or self.pending or self.lock:
            return
        if not any(self.pos.values()):
            self.finish(t)
            return
        if r["status"] == "opening":
            if sum(self.pos.values()) == 0:
                r.update(status="holding", pairedAt=t, paired=abs(self.pos["L"]))
            else:
                r["status"] = "repairing"
        if r["status"] == "holding":
            sign = -1 if self.pos["L"] > 0 else 1
            pair = self.m.pair(t, sign, abs(self.pos["L"]))
            expiry = t >= r["pairedAt"] + 1800000
            if pair and (pair[1] >= 0 or expiry):
                r.update(
                    status="closing",
                    exitReason="time" if expiry else "spread",
                    exitBp=pair[1],
                )
                for v in VENUES:
                    self.send(t, v, pair[0][v], "exit")
                return
            if not expiry:
                return
            r.update(status="closing", exitReason="time")
            self.unpriced_exit += 1
        for v, q in self.pos.items():
            if not q:
                continue
            quote = self.m.price(v, t, -1 if q > 0 else 1, abs(q))
            if quote and self.last_try.get(v) != quote["seq"]:
                self.send(t, v, quote, "repair")

    def mark(self, t):
        self.last_mark = None
        if self.lock:
            self.missing_marks += 1
            return
        equity = sum(self.cash.values())
        for v, q in self.pos.items():
            if not q:
                continue
            price = self.m.price(v, t, -1 if q > 0 else 1, abs(q))
            if not price:
                self.missing_marks += 1
                return
            equity += (price["amount"] - self.basis[v]) * (1 if q > 0 else -1)
            equity -= price["amount"] * (FEE[v] + self.extra)
        self.last_mark = equity
        self.mtm_peak = max(self.mtm_peak, equity)
        self.mtm_dd = max(self.mtm_dd, self.mtm_peak - equity)

    def tick(self, t):
        if t in self.settle and not self.lock:
            for v, q in self.pos.items():
                if q:
                    value, low, high = funding(v, q, self.settle[t])
                    self.active["funding"].append(
                        {
                            "at": t,
                            "v": v,
                            "qty": q,
                            "value": value,
                            "low": low,
                            "high": high,
                        }
                    )
                    self.cash[v] += value
        for v, o in list(self.pending.items()):
            if t == o["arrival"]:
                self.arrive(t, v)
        self.progress(t)
        if t in self.triggers:
            self.enter(t, self.triggers[t])
        self.mark(t)


def summary(engine, end):
    rows = engine.rows
    status = Counter(r["status"] for r in rows)
    byhour = defaultdict(D)
    flows = defaultdict(D)
    closed = []
    gross = fees = extra = fund = low = high = ZERO
    orderstates = Counter()
    repairs = 0
    repaired = ZERO
    for r in rows:
        if not r["orders"]:
            continue
        orders = r["orders"]
        for o in orders:
            orderstates[o.get("state", "in_flight")] += 1
            if o["action"] == "repair":
                repairs += 1
                repaired += o.get("filled", ZERO)
        r["gross"] = sum((o.get("pnl", ZERO) for o in orders), ZERO)
        r["fees"] = sum((o.get("fee", ZERO) for o in orders), ZERO)
        r["extra"] = sum((o.get("extra", ZERO) for o in orders), ZERO)
        r["settled"] = sum((f["value"] for f in r["funding"]), ZERO)
        gross += r["gross"]
        fees += r["fees"]
        extra += r["extra"]
        fund += r["settled"]
        low += sum((f["low"] for f in r["funding"]), ZERO)
        high += sum((f["high"] for f in r["funding"]), ZERO)
        for o in orders:
            if o.get("filled"):
                flows[o["arrival"]] += o["pnl"] - o["fee"] - o["extra"]
        for f in r["funding"]:
            flows[f["at"]] += f["value"]
        r["net"] = None
        if "end" in r:
            r["net"] = r["gross"] - r["fees"] - r["extra"] + r["settled"]
            hour = datetime.fromtimestamp(r["end"] / 1000, UTC).strftime(
                "%Y-%m-%dT%H:00Z"
            )
            byhour[hour] += r["net"]
            if r["status"] == "closed":
                closed.append((r["net"], r["id"], hour))
    peak = dd = balance = ZERO
    for t in sorted(flows):
        balance += flows[t]
        peak = max(peak, balance)
        dd = max(dd, peak - balance)
    assert abs(balance - sum(engine.cash.values())) < D("1e-16")
    complete = not (
        engine.active or engine.pending or engine.lock or any(engine.pos.values())
    )
    net = balance if complete else None
    best = max(closed, default=None)
    besthour = max(byhour, key=byhour.get) if byhour else None
    naked = engine.intervals
    longest = 0
    previous = None
    for i in naked:
        if previous != i["start"]:
            start = i["start"]
        previous = i["end"] or end
        longest = max(longest, previous - start)
    flat = sum(byhour.values(), ZERO)
    paired_net = sum((x[0] for x in closed), ZERO)
    return {
        "name": engine.name,
        "triggers": len(rows),
        "statuses": status,
        "orders": orderstates,
        "repairs": repairs,
        "repairedQty": repaired,
        "closed": len(closed),
        "closeHours": len({r[2] for r in closed}),
        "gross": gross,
        "fees": fees,
        "extra": extra,
        "borrow": 0,
        "transfers": 0,
        "exchange": 0,
        "points": 0,
        "funding": fund,
        "fundingLow": low,
        "fundingHigh": high,
        "realizedCash": balance,
        "closedNet": paired_net,
        "failedEntryNet": flat - paired_net,
        "finishedNet": flat,
        "finishedExBest": flat - best[0] if best else None,
        "finishedExHour": flat - byhour[besthour] if besthour else None,
        "endMark": engine.last_mark,
        "net": net,
        "netLow": net - fund + low if complete else None,
        "netHigh": net - fund + high if complete else None,
        "accountNet": None,
        "byHour": byhour,
        "bestBatch": best[1] if best else None,
        "bestNet": best[0] if best else None,
        "exBest": net - best[0] if complete and best else None,
        "bestHour": besthour,
        "exHour": net - byhour[besthour] if complete and besthour else None,
        "cashDrawdown": dd,
        "markedDrawdown": engine.mtm_dd,
        "missingMarks": engine.missing_marks,
        "maxNaked": max((i["notional"] for i in naked), default=ZERO),
        "maxNakedMs": longest,
        "nakedCount": len(naked),
        "unpricedExit": engine.unpriced_exit,
        "peakReserve": engine.peak_reserve,
        "initialRequired": engine.required,
        "venueCash": engine.cash,
        "position": engine.pos,
        "locked": engine.lock,
        "pending": list(engine.pending),
        "heldReserve": engine.active["reserve"] if engine.active else balances(),
    }


def run(dest):
    meta = json.loads((SOURCE / "L2-meta.json").read_text())
    receipt = json.loads((SOURCE / "closed/L2-receipt.json").read_text())
    settlements = json.loads((DATA / "inputs.json").read_text())["settlements"]
    assert [s["hour"] for s in settlements] == list(
        range(1797228000000, 1797247065000, HOUR)
    )
    signals = json.loads(
        subprocess.check_output(["node", "scripts/xmr-triggers.mjs", str(RAW)])
    )
    m = Market()
    engines = [Replay(k, m, x, settlements) for k, x in signals.items()]
    times = [meta["start"]]

    def advance(until):
        while times[0] <= until and times[0] < meta["end"]:
            for e in engines:
                e.tick(times[0])
            times[0] += 100

    digest = hashlib.sha256()
    with gzip.open(RAW, "rb") as f:
        for line in f:
            digest.update(line)
            if b'"XMR"' not in line and b'"FX"' not in line:
                continue
            row = json.loads(line, parse_float=D)
            advance(row[0])
            m.apply(row)
    assert digest.hexdigest() == receipt["sha256"]
    advance(meta["end"])
    dest.mkdir(parents=True, exist_ok=False)
    for engine in engines:
        s = summary(engine, meta["end"])
        s.update(source=receipt["sha256"], start=meta["start"], end=meta["end"])
        for key, records in [("ledger", engine.rows), ("exposure", engine.intervals)]:
            text = "".join(dump(r) + "\n" for r in records)
            (dest / (engine.name + "-" + key + ".ndjson")).write_text(text)
            s[key + "Hash"] = hashlib.sha256(text.encode()).hexdigest()
        (dest / (engine.name + ".json")).write_text(
            json.dumps(s, indent=2, default=lambda x: format(x, "f")) + "\n"
        )
        print(
            engine.name,
            s["statuses"],
            s["orders"],
            s["net"],
            s["position"],
            s["pending"],
        )


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Reproduction requires assertions enabled")
    run(Path(sys.argv[1]))
