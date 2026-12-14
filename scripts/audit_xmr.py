"""Independent audit for the two frozen, completed XMR replay runs. No trading code imported."""

import gzip
import json
import sys
from collections import Counter, defaultdict
from datetime import UTC, datetime
from decimal import Decimal as D
from hashlib import sha256
from math import ceil
from pathlib import Path

root = Path("docs/gatex-discovery")
folder = root / "xmr/results"
hours = {
    r["hour"]: r
    for r in json.loads((root / "xmr/inputs.json").read_text())["settlements"]
}
receipt = json.loads((root / "lighter/closed/L2-receipt.json").read_text())
start, end = 1797225465000, 1797247065000
venues = "EL"


def check(a, b):
    assert abs(D(a) - D(b)) < D("1e-16"), (a, b)


def load(key, s):
    data = (folder / (s["name"] + "-" + key + ".ndjson")).read_bytes()
    assert sha256(data).hexdigest() == s[key + "Hash"]
    return [json.loads(line, parse_float=D) for line in data.splitlines()]


def costs(v, amt, stress):
    return (amt * 35 / 100000 if v == "E" else D(0), amt / 10000 if stress else D(0))


def audit(name):
    s = json.loads((folder / (name + ".json")).read_text())
    assert (s["source"], s["name"], s["start"], s["end"]) == (
        receipt["sha256"],
        name,
        start,
        end,
    )
    rows = load("ledger", s)
    exposure = load("exposure", s)
    stress = name == "stress"
    assert len(rows) == s["triggers"] == (312 if stress else 378)
    assert Counter(r["status"] for r in rows) == s["statuses"]
    assert len({r["t"] for r in rows}) == len(rows)
    totals = defaultdict(D)
    cash, required, peak = Counter(), Counter(), Counter()
    byhour = defaultdict(D)
    paired = []
    states = Counter()
    order_ids = set()
    segments = []
    checkpoints = {}
    decisions = defaultdict(list)
    arrivals = defaultdict(list)
    flows = defaultdict(D)
    busy_until = start
    longest = 0
    naked_start = None
    for n, r in enumerate(rows, 1):
        assert r["id"] == n and start <= r["t"] < end and r["t"] % 100 == 0
        if n > 1:
            assert rows[n - 2]["t"] < r["t"]
        orders = r["orders"]
        if r["t"] < busy_until:
            assert r["status"] == "busy" and not orders
            continue
        assert [o["venue"] for o in orders[:2]] == ["E", "L"]
        busy_until = r.get("end", end)
        size = D(r["size"])
        assert not size % D(".01")
        pos = Counter()
        # Signed trade cash plus the cost basis of any open lot equals realized gross.
        trade_cash = fees = extra = settled = D(0)
        basis = {}
        events = defaultdict(list)
        for i, o in enumerate(orders):
            v = o["venue"]
            side = o["side"]
            q, limit, fill, amt = map(
                D, (o["size"], o["limit"], o["filled"], o["amount"])
            )
            assert o["orderId"] not in order_ids
            order_ids.add(o["orderId"])
            assert side in (-1, 1) and 0 <= fill <= q and q >= D(".01")
            assert not q % D(".001" if v == "L" else ".01")
            assert v != "L" or q * limit >= 10
            assert (
                o["decision"] >= r["t"]
                and o["arrival"] <= busy_until
                and o["arrival"] < end
            )
            assert o["arrival"] - o["decision"] == 100 + 300 * (v == "L") + 400 * stress
            assert o["reduceOnly"] == (i >= 2) == (o["action"] != "open")
            if i < 2:
                assert q == size and o["decision"] == r["t"]
                assert side == (1 if r["side"] == (v == "E") else -1)
                a, b = costs(v, limit * q, stress)
                need = D(ceil((limit * q * D("1.10") + 2 * (a + b)) * 100)) / 100
                check(need, r["reserve"][v])
                assert need <= 120 + cash[v]
                peak[v] = max(peak[v], need)
                required[v] = max(required[v], need - cash[v])
            elif o["action"] == "repair":
                totals["repairs"] += 1
                totals["repairedQty"] += fill
            else:
                assert o["action"] == "exit" and "pairedAt" in r
            assert (amt > 0) == (fill > 0) and side * (amt - fill * limit) <= 0
            assert o["state"] == (
                "cancelled" if not fill else "filled" if fill == q else "partial"
            )
            states[o["state"]] += 1
            decisions[o["decision"]].append(o)
            arrivals[o["arrival"]].append(o)
            events[o["arrival"]].append(o)
        expected = []
        for t in sorted(set(events) | {h for h in hours if r["t"] <= h <= busy_until}):
            if t in hours:
                h = hours[t]
                for v in venues:
                    if not pos[v]:
                        continue
                    expected.append((t, v, pos[v]))
                    if v == "L":
                        rates = [
                            D(h[v]["value"])
                            * (-1 if h[v]["direction"] == "long" else 1)
                        ] * 3
                    else:
                        rates = [
                            -D(h[v]["f"]) * D(h["E_mark_minute"][k])
                            for k in ("o", "l", "h")
                        ]
                    vals = [x * pos[v] for x in rates]
                    item = r["funding"][len(expected) - 1]
                    for key, x in zip(
                        ("value", "low", "high"),
                        (vals[0], min(vals), max(vals)),
                        strict=True,
                    ):
                        check(x, item[key])
                    totals["fundingLow"] += min(vals)
                    totals["fundingHigh"] += max(vals)
                    settled += vals[0]
                    cash[v] += vals[0]
                    flows[t] += vals[0]
            for o in events[t]:
                v = o["venue"]
                amt, fill = D(o["amount"]), D(o["filled"])
                a, b = costs(v, amt, stress)
                check(a, o["fee"])
                check(b, o["extra"])
                fees += a
                extra += b
                if o["reduceOnly"]:
                    assert pos[v] * o["side"] == -D(o["size"])
                if not fill:
                    continue
                before = sum(pos.values())
                trade_cash -= o["side"] * amt
                if o["reduceOnly"]:
                    pnl = o["side"] * (fill * basis[v] - amt)
                else:
                    basis[v] = amt / fill
                    pnl = D(0)
                check(pnl, o["pnl"])
                cash[v] += pnl - a - b
                flows[t] += pnl - a - b
                pos[v] += o["side"] * fill
                after = sum(pos.values())
                if before:
                    segments[-1]["end"] = t
                if after:
                    if not before:
                        naked_start = t
                    segments.append(
                        {
                            "start": t,
                            "batch": n,
                            "qty": after,
                            "notional": abs(after) * amt / fill,
                        }
                    )
                elif before:
                    longest = max(longest, t - naked_start)
                    naked_start = None
            checkpoints[t] = (sum(cash.values()), dict(pos), basis.copy())
        assert expected == [(f["at"], f["v"], D(f["qty"])) for f in r["funding"]]
        gross = trade_cash + sum(pos[v] * basis.get(v, 0) for v in venues)
        for key, k, x in [
            ("gross", "gross", gross),
            ("extra", "extra", extra),
            ("fees", "fees", fees),
            ("funding", "settled", settled),
        ]:
            totals[key] += x
            check(x, r[k])
        net = gross - fees - extra + settled
        e, l = (D(o["filled"]) for o in orders[:2])
        if e == l and e:
            assert r["pairedAt"] == orders[1]["arrival"] and D(r["paired"]) == e
        if "end" in r:
            assert not any(pos.values()) and r["end"] == max(events)
            check(net, r["net"])
            hour = datetime.fromtimestamp(r["end"] / 1000, UTC).strftime(
                "%Y-%m-%dT%H:00Z"
            )
            byhour[hour] += net
            if e == l and e:
                assert r["status"] == "closed"
                paired.append((net, n, hour))
            else:
                assert r["status"] == ("repaired_entry" if e or l else "no_fill")
        else:
            assert r["status"] == "holding" and e == l > 0 and r["net"] is None
            assert r["reserve"] == s["heldReserve"] and end - r["pairedAt"] < 1800000
            for v in venues:
                check(pos[v], s["position"][v])
    assert states == s["orders"] and not s["pending"] and not s["locked"]
    assert len(segments) == s["nakedCount"] == len(exposure) and naked_start is None
    for a, b in zip(segments, exposure, strict=True):
        for k, x in a.items():
            check(x, b[k])
    for key, d in [
        ("initialRequired", required),
        ("peakReserve", peak),
        ("venueCash", cash),
        ("byHour", byhour),
    ]:
        assert set(d) == set(s[key])
        for k, x in d.items():
            check(x, s[key][k])
    assert all(
        s[k] is None
        for k in ("net", "netLow", "netHigh", "exBest", "exHour", "accountNet")
    )
    assert not any(s[k] for k in ("borrow", "exchange", "transfers", "points"))
    best = max(paired)
    flat = sum(byhour.values())
    best_hour = max(byhour, key=byhour.get)
    running = high = dd = D(0)
    for t in sorted(flows):
        running += flows[t]
        high = max(high, running)
        dd = max(dd, high - running)
    check(running, sum(cash.values()))
    assert s["bestHour"] == best_hour
    totals.update(
        maxNakedMs=longest,
        maxNaked=max(x["notional"] for x in segments),
        bestBatch=best[1],
        bestNet=best[0],
        closed=len(paired),
        closeHours=len({p[2] for p in paired}),
        closedNet=sum(p[0] for p in paired),
        finishedNet=flat,
        finishedExBest=flat - best[0],
        finishedExHour=flat - byhour[best_hour],
        realizedCash=running,
        cashDrawdown=dd,
    )
    totals["failedEntryNet"] = flat - totals["closedNet"]
    for key, x in totals.items():
        check(x, s[key])
    print(
        name,
        len(rows),
        "triggers",
        len(order_ids),
        "orders",
        len(segments),
        "exposure segments, ledger OK",
    )
    return s, checkpoints, decisions, arrivals


def depth(book, t, side, q, limit=None):
    if not book or not (0 < t - book[0] <= 2000 and 0 <= t - book[4] <= 2000):
        return None
    amt = D(0)
    price = None
    remaining = q
    for p, n in book[5 if side < 0 else 6]:
        if not remaining or (limit is not None and (p - limit) * side > 0):
            break
        price = p
        amt += min(n, remaining) * p
        remaining = max(remaining - n, D(0))
    return q - remaining, amt, price


def audit_quotes(s, checkpoints, decisions, arrivals):
    pos = basis = {}
    stress = s["name"] == "stress"
    cash = dd = high = D(0)
    gaps = 0
    for t in range(start, end, 100):
        books = yield
        for o in decisions.get(t, ()):
            b = books[o["venue"]]
            assert b[1] == o["seq"]
            done, _, limit = depth(b, t, o["side"], D(o["size"]))
            check(done, o["size"])
            check(limit, o["limit"])
        for o in arrivals.get(t, ()):
            b = books[o["venue"]]
            assert b[1] == o["fillSeq"]
            done, amt, _ = depth(b, t, o["side"], D(o["size"]), D(o["limit"]))
            check(done, o["filled"])
            check(amt, o["amount"])
        if t in checkpoints:
            cash, pos, basis = checkpoints[t]
        equity = cash
        for v, q in pos.items():
            if not q:
                continue
            price = depth(books.get(v), t, 1 if q < 0 else -1, abs(q))
            if (
                not price
                or price[0] != abs(q)
                or (v == "L" and price[2] * abs(q) < 10)
                or abs(q) < D(".01")
            ):
                gaps += 1
                break
            equity += q * (price[1] / abs(q) - basis[v]) - sum(
                costs(v, price[1], stress)
            )
        else:
            high = max(high, equity)
            dd = max(dd, high - equity)
    check(dd, s["markedDrawdown"])
    check(gaps, s["missingMarks"])
    check(equity, s["endMark"])
    print(s["name"], "decision and arrival books, fills, 216000 valuations OK")
    yield


def verify_raw(runs):
    readers = [audit_quotes(*run) for run in runs]
    for reader in readers:
        next(reader)
    books = {}
    clock = start
    digest = sha256()

    def advance(until):
        nonlocal clock
        while clock <= until and clock < end:
            for reader in readers:
                reader.send(books)
            clock += 100

    with gzip.open(".local-data/lighter-v1/L2/events.ndjson.gz", "rb") as raw:
        for line in raw:
            digest.update(line)
            if b'"XMR"' not in line:
                continue
            event = json.loads(line, parse_float=D)
            advance(event[0])
            if event[2] == "-" and event[4] == "XMR":
                books.pop(event[3], None)
            elif event[2] in ("E", "L") and event[3] == "XMR":
                books[event[2]] = event
    advance(end)
    assert clock == end and digest.hexdigest() == receipt["sha256"]
    print("raw SHA-256 OK")


if __name__ == "__main__":
    if not __debug__ or sys.argv[1:] not in ([], ["--raw"]):
        raise SystemExit("python3 scripts/audit_xmr.py [--raw] with assertions enabled")
    runs = [audit(name) for name in ("baseCase", "stress")]
    if "--raw" in sys.argv:
        verify_raw(runs)
