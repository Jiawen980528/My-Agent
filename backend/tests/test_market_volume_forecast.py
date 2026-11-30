import unittest

from app.services.market_volume_forecast import aggregate_amount_rows, forecast_market_amount, forecast_market_amount_from_snapshot


class MarketVolumeForecastTests(unittest.TestCase):
    def test_aggregates_real_amount_by_minute(self):
        rows = aggregate_amount_rows([
            {"datetime": "2026-11-08 09:30:01", "amount": 100},
            {"datetime": "2026-11-08 09:30:59", "amount": 25},
            {"datetime": "2026-11-08 09:31", "amount": 50},
        ])
        self.assertEqual(rows, [
            {"datetime": "2026-11-08 09:30", "amount": 125.0},
            {"datetime": "2026-11-08 09:31", "amount": 50.0},
        ])

    def test_forecast_uses_aggregated_market_amount_not_price(self):
        current = [{"datetime": "2026-11-08 09:30", "amount": 40},
                   {"datetime": "2026-11-08 10:00", "amount": 60}]
        history = [[{"datetime": f"2026-11-0{day} 09:30", "amount": 100},
                    {"datetime": f"2026-11-0{day} 10:00", "amount": 100},
                    {"datetime": f"2026-11-0{day} 15:00", "amount": 400}]
                   for day in range(1, 4)]
        result = forecast_market_amount(current, history)
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["forecast_amount"], 300)
        self.assertEqual(result["prior_session_amount"], 600)
        self.assertEqual(result["historical_median_amount"], 600)
        self.assertAlmostEqual(result["current_vs_prior_pct"], -83.33, places=2)
        self.assertEqual(result["current_vs_historical_median_pct"], result["current_vs_prior_pct"])

    def test_snapshot_fallback_uses_real_cumulative_amount_and_time_ratio(self):
        rows = [{"symbol": f"S{i:04d}", "amount": 1000.0} for i in range(100)]
        result = forecast_market_amount_from_snapshot(
            rows, [200000.0, 220000.0, 240000.0],
            progress_ratio=0.5, as_of="10:30", source="TickFlow实时行情快照",
        )
        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["current_cumulative_amount"], 100000.0)
        self.assertEqual(result["forecast_amount"], 200000.0)
        self.assertIn("不是预测置信区间", result["range_label"])
        self.assertEqual(result["covered_symbol_count"], 100)
        self.assertIn("不是全量分钟", result["coverage_notice"])


if __name__ == "__main__":
    unittest.main()
