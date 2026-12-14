"""Synthetic faults use the same Replay entry and order state machine as L2."""

import unittest
from decimal import Decimal as D

from xmr_replay import Market, Replay, funding, summary, tradable


class Faults(unittest.TestCase):
    def book(self, t, n, v, bid, size="10"):
        price = D(bid)
        self.m.apply(
            [t, n, v, "XMR", t, [[price, D(size)]], [[price + D(".01"), D(10)]]]
        )

    def setUp(self):
        self.m = Market()
        self.m.apply([800, 1, "FX", D(1), D(1)])
        self.book(900, 2, "L", "349.99")
        self.book(900, 3, "E", "351")
        self.e = Replay("stress", self.m, [[1000, 0, "0.28", 2, 3, 1]], [])

    def ticks(self, *times):
        for t in times:
            self.e.tick(t)

    def test_exit_and_cost(self):
        self.ticks(1000, 1500, 1800)
        self.book(1850, 4, "L", "352")
        self.ticks(1900, 2400, 2700)
        s = summary(self.e, 2800)
        self.assertEqual(s["closed"], 1)
        self.assertEqual(
            s["net"],
            D(".28") * (D("1.99") - D("702.01") * D(".00045") - D(702) * D(".0001")),
        )
        self.assertTrue(all(o["reduceOnly"] for o in self.e.rows[0]["orders"][2:]))

    def test_partial_entry_repairs_both_without_reversing(self):
        self.ticks(1000)
        self.book(1400, 4, "E", "351", ".12")
        self.ticks(1500, 1800)
        self.assertEqual(self.e.pos, {"E": D("-.12"), "L": D(".28")})
        self.assertEqual(
            [o["size"] for o in self.e.pending.values()], [D(".12"), D(".28")]
        )
        self.ticks(2300, 2600)
        s = summary(self.e, 2700)
        self.assertEqual(s["repairedQty"], D(".40"))
        self.assertEqual(s["maxNakedMs"], 1100)
        self.assertEqual(s["closed"], 0)
        self.assertFalse(any(self.e.pos.values()))

    def test_one_leg_and_failed_repair_block_until_flat(self):
        self.ticks(1000)
        self.book(1400, 4, "E", "350.90")
        self.ticks(1500, 1800)
        self.book(2500, 5, "L", "349")
        self.ticks(2600)
        self.e.enter(2700, [2700, 0, ".28", 5, 4, 1])
        self.assertEqual(self.e.rows[-1]["status"], "busy")
        self.assertEqual(self.e.pos["L"], D(".28"))
        self.assertTrue(self.e.pending["L"]["reduceOnly"])
        self.ticks(3400)
        self.assertEqual(self.e.rows[0]["status"], "repaired_entry")
        self.assertFalse(any(self.e.pos.values()))

    def test_timeout_query_and_duplicate(self):
        self.ticks(1000)
        o = self.e.pending["E"]
        self.e.arrive(1500, "E", timeout=True)
        self.assertEqual(o["query"], o["orderId"])
        self.e.confirm(o, 1500, o["filled"], o["amount"], 3)
        self.assertEqual(self.e.pos["E"], D("-.28"))

    def test_unknown_answer_locks(self):
        self.ticks(1000)
        self.e.arrive(1500, "E", timeout=True, answer=False)
        self.ticks(1800)
        self.e.enter(1900, [1900, 0, ".28", 2, 3, 1])
        self.assertEqual(self.e.rows[-1]["status"], "locked")
        self.assertEqual(self.e.pos["L"], D(".28"))
        self.assertIsNone(summary(self.e, 2000)["net"])

    def test_disconnect_invalidates_inflight_even_after_reconnect(self):
        self.ticks(1000)
        self.m.apply([1200, 4, "-", "E", "XMR"])
        self.book(1300, 5, "E", "351")
        self.ticks(1500, 1800)
        self.assertEqual(self.e.lock, "unknown_order")
        self.assertIn("E", self.e.pending)
        self.assertIsNone(self.e.last_mark)

    def test_cutoff_keeps_position_and_no_synthetic_close(self):
        self.ticks(1000, 1500, 1800)
        s = summary(self.e, 1900)
        self.assertEqual(s["position"]["L"], D(".28"))
        self.assertIsNone(s["net"])
        self.assertIsNotNone(s["endMark"])

    def test_small_residual_cannot_trade_below_minimum(self):
        self.assertFalse(tradable("L", D(".029"), D(342)))
        self.assertTrue(tradable("L", D(".029"), D(345)))
        self.assertFalse(tradable("E", D(".029"), D(345)))

    def test_dust_blocks_entry_until_price_recovers(self):
        self.ticks(1000)
        self.m.apply(
            [
                1400,
                4,
                "L",
                "XMR",
                1400,
                [[D(341), D(10)]],
                [[D(342), D(".029")], [D(351), D(10)]],
            ]
        )
        self.ticks(1500, 1800, 2300)
        self.assertEqual(self.e.pos["L"], D(".029"))
        self.assertFalse(self.e.pending)
        self.e.enter(2400, [2400, 0, ".28", 4, 3, 1])
        self.assertEqual(self.e.rows[-1]["status"], "busy")
        self.book(2450, 5, "L", "345")
        self.ticks(2500, 3300)
        self.assertFalse(any(self.e.pos.values()))
        self.assertEqual(self.e.rows[0]["status"], "repaired_entry")

    def test_no_cross_venue_margin(self):
        self.e.cash.update(E=D(-20), L=D(100))
        self.ticks(1000)
        self.assertEqual(self.e.rows[0]["status"], "margin")
        self.assertFalse(self.e.pending)

    def test_funding_sign_and_bounds(self):
        r = {
            "L": {"direction": "short", "value": "0.1"},
            "E": {"f": ".001"},
            "E_mark_minute": {"o": 350, "l": 340, "h": 360},
        }
        self.assertEqual(funding("L", D(1), r)[0], D(".1"))
        self.assertEqual(funding("E", D(1), r), (D("-.35"), D("-.36"), D("-.34")))


if __name__ == "__main__":
    unittest.main()
