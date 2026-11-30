from app.modules import market


def test_daily_kline_prefers_tickflow_bridge(monkeypatch):
    monkeypatch.setattr(market, "get_tickflow_context", lambda symbols, days: {
        "klines": [{
            "symbol": "159558.SZ", "source": "TickFlow Pro",
            "rows": [{"date": "2026-11-28", "close": 1.23}],
        }],
    })
    def fail_public(*args, **kwargs):
        raise AssertionError("public daily source must not be called when TickFlow is available")
    monkeypatch.setattr(market, "_get_json", fail_public)
    result = market.get_daily_kline("159558", 120)
    assert result["source"] == "TickFlow Pro"
    assert result["bars"][0]["close"] == 1.23


def test_one_minute_kline_prefers_tickflow_bridge(monkeypatch):
    monkeypatch.setattr(market, "get_tickflow_portfolio", lambda path, params: {
        "source": "TickFlow Pro", "rows": [{
            "datetime": "2026-11-28 09:31:00", "open": 1.2, "high": 1.24,
            "low": 1.19, "close": 1.23, "volume": 100, "amount": 123,
        }],
    })
    def fail_public(*args, **kwargs):
        raise AssertionError("public minute source must not be called when TickFlow is available")
    monkeypatch.setattr(market, "_get_json", fail_public)
    result = market.get_intraday_kline("159558", 1, 240, "2026-11-28")
    assert result["realtime_level"] == "TickFlow Pro"
    assert result["bars"][0]["close"] == 1.23


def test_daily_batch_helper_uses_tickflow_bridge(monkeypatch):
    captured = {}

    def fake_portfolio(path, params):
        captured.update(path=path, params=params)
        return {"source": "TickFlow Pro", "data": {"159558.SZ": [{"close": 1.23}]}}

    monkeypatch.setattr(market, "get_tickflow_portfolio", fake_portfolio)
    result = market.get_tickflow_daily_batch(["159558"], 20)
    assert captured["path"] == "portfolio-daily-batch"
    assert captured["params"]["symbols"] == "159558.SZ"
    assert result["source"] == "TickFlow Pro"


def test_scanner_quote_overlay_uses_tickflow_without_replacing_universe_metadata(monkeypatch):
    rows = [{"f12": "159558", "f14": "旧名称", "f2": 1.0, "f3": 0.0, "f20": 123.0}]
    monkeypatch.setattr(market, "get_tickflow_portfolio", lambda path, params: {
        "source": "TickFlow Pro", "items": [{
            "symbol": "159558.SZ", "name": "半导体ETF", "price": 1.23,
            "change_pct": 2.5, "volume": 100, "amount": 123,
        }],
    })
    result, used = market._tickflow_enrich_spots(rows)
    assert used is True
    assert result[0]["f14"] == "半导体ETF"
    assert result[0]["f2"] == 1.23
    assert result[0]["f3"] == 2.5
    assert result[0]["f20"] == 123.0
