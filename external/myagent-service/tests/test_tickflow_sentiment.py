from app.modules import market


def test_all_market_sentiment_prefers_tickflow_aggregate(monkeypatch):
    monkeypatch.setattr(
        market,
        "get_tickflow_context",
        lambda symbols: {
            "source": "TickFlow Pro",
            "as_of": "2026-11-29 10:15:00",
            "market": {
                "as_of": "2026-11-29 10:15:00",
                "quote_status": {"is_trading_hours": True, "interval_s": 3},
                "breadth": {"total": 5000, "up": 2800, "down": 1900, "flat": 300},
                "emotion": {"score": 67, "label": "偏热"},
                "amount": {"total": 1230000000000},
            },
        },
    )
    result = market.market_sentiment(scope="all")
    assert result["source"] == "TickFlow Pro"
    assert result["total"] == 5000
    assert result["up"] == 2800
    assert result["score"] == 67
    assert result["is_live"] is True
    assert result["amount"]["total"] == 1230000000000


def test_scoped_sentiment_does_not_claim_tickflow_all_market_snapshot(monkeypatch):
    monkeypatch.setattr(market, "get_tickflow_context", lambda symbols: {})
    monkeypatch.setattr(market, "all_a_share_symbols", lambda: ["000001", "000002"])
    monkeypatch.setattr(
        market,
        "quote_symbols",
        lambda symbols: {
            "000001": {"symbol": "000001", "name": "甲", "price": 10, "pct": 1},
            "000002": {"symbol": "000002", "name": "乙", "price": 10, "pct": -1},
        },
    )
    result = market.market_sentiment(scope="hs")
    assert result["scope"] == "hs"
    assert "TickFlow统一市场快照" not in result["notice"]


def test_all_market_sentiment_does_not_expose_unavailable_source_when_snapshot_exists(monkeypatch):
    monkeypatch.setattr(
        market,
        "get_tickflow_context",
        lambda symbols: {
            "source": "unavailable",
            "as_of": "2026-11-29",
            "market": {
                "as_of": "2026-11-29",
                "quote_status": {"is_trading_hours": False, "interval_s": 60},
                "breadth": {"total": 2, "up": 1, "down": 1, "flat": 0},
                "emotion": {"score": 50, "label": "均衡"},
            },
        },
    )
    result = market.market_sentiment(scope="all")
    assert result["source"] == "TickFlow"
    assert result["total"] == 2
