"""(ai) Quick checks that need no servers: python3 -m unittest discover tests"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import loadtest as lt  # noqa: E402
import reportcard as rc  # noqa: E402


def result(**changes):
    return {"failures": {}, "response": {"p95": 0.5, "longest": 0.9}, "slow": {"line": 0, "line_of": 0},
            "entry": {"early": None, "late": None}, "unfinished": 0, **changes}


class Arrivals(unittest.TestCase):
    def test_every_pattern_sends_everyone_in_order_and_in_time(self):
        for pattern in lt.PATTERNS:
            for n in (1, 10, 1000):
                times = lt.arrivals(pattern, n, 10)
                self.assertEqual(len(times), n, pattern)
                self.assertEqual(times, sorted(times), pattern)
                self.assertTrue(0 <= times[0] and times[-1] <= 10, pattern)

    def test_shapes(self):
        busiest = lambda p: max(sum(s <= t < s + 1 for t in lt.arrivals(p, 1000, 10)) for s in range(10))  # noqa: E731
        self.assertAlmostEqual(busiest("rush"), 281, delta=2)
        self.assertAlmostEqual(busiest("wave"), 214, delta=2)
        self.assertEqual(busiest("once"), 1000)

    def test_window_is_stretched(self):
        self.assertAlmostEqual(lt.arrivals("rush", 1000, 60)[-1], 60, delta=1)


class Criteria(unittest.TestCase):
    RULES = [1, 2, 2, 4]

    def test_limits(self):
        self.assertEqual(rc.limits_for(0.1, self.RULES), (1, 2))
        self.assertEqual(rc.limits_for(2, self.RULES), (4, 8))

    def test_judge(self):
        whats = lambda r: [x["what"] for x in rc.judge(r, (1, 2), 0.5)]  # noqa: E731
        self.assertEqual(whats(result()), [])
        self.assertEqual(whats(result(failures={"HTTP 500": 1})), ["errors"])
        self.assertEqual(whats(result(response={"p95": 1.1, "longest": 1.5})), ["most"])
        self.assertEqual(whats(result(response={"p95": 0.9, "longest": 2.1})), ["all"])
        self.assertEqual(whats(result(response={"p95": None, "longest": None}, failures={"timeout": 9})), ["errors"])
        self.assertEqual(whats(result(slow={"line": 6, "line_of": 100})), ["waiting page"])
        self.assertEqual(whats(result(entry={"early": 0.5, "late": 0.8})), ["rising"])
        self.assertEqual(whats(result(unfinished=3)), ["stopped"])

    def test_halfway(self):
        self.assertEqual([rc.halfway(a, b) for a, b in ((500, 1000), (10, 25), (25, 50), (250, 500))], [750, 18, 38, 375])


if __name__ == "__main__":
    unittest.main()
