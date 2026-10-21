"""Pure arithmetic evidence, explicitly not real-market strategy validation."""
import importlib.util
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / "builtin" / "strategies"


def compute(slug):
    spec = importlib.util.spec_from_file_location(slug, ROOT / slug / "python" / "compute.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.analyze


class BuiltinComputeTests(unittest.TestCase):
    def test_trend_uses_its_own_moving_averages_and_volume_and_rejects_missing(self):
        analyze = compute("trend-pullback")
        bars = [{"code": "600000.SH", "date": f"{i:03}", "close": 100 + i * 0.1, "volume": 50 if i >= 55 else 100} for i in range(60)]
        result = analyze(bars, {})
        self.assertEqual(result["action"], "buy")
        self.assertGreater(result["features"]["ma20"], result["features"]["ma60"])
        self.assertEqual(analyze(bars, {"pullbackPct": 0})["action"], "observe")
        with self.assertRaises(ValueError):
            analyze(bars[:20], {})
        bars[-1]["volume"] = None
        with self.assertRaises(ValueError):
            analyze(bars, {})

    def test_gap_uses_parameters_and_does_not_impute_bad_prices(self):
        analyze = compute("gap-up")
        bars = [{"code": "600000.SH", "date": "2024-01-02", "close": 10}, {"code": "600000.SH", "date": "2024-01-03", "open": 10.3, "close": 10.4, "amount": 100000000}]
        self.assertEqual(analyze(bars, {})["action"], "buy")
        self.assertEqual(analyze(bars, {"minGapPct": 4})["action"], "observe")
        with self.assertRaises(ValueError):
            analyze(bars, {"minGapPct": 5, "maxGapPct": 1})
        bars[-1]["close"] = float("nan")
        with self.assertRaises(ValueError):
            analyze(bars, {})
