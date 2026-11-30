"""Ensure forecast responses preserve the configured minute source."""

import asyncio
from datetime import date
from types import SimpleNamespace

import polars as pl

from app.api import myagent_bridge
from app.tickflow.capabilities import Cap, CapabilityLimits, CapabilitySet


def _request(repo):
    return SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(
        repo=repo, capabilities=CapabilitySet({Cap.KLINE_MINUTE_BY_SYMBOL: CapabilityLimits()}),
    )))


def test_symbol_forecast_reports_selected_minute_source(monkeypatch):
    repo = SimpleNamespace(resolve_asset_type=lambda _symbol: "stock")
    frame = pl.DataFrame({
        "symbol": ["600519.SH", "600519.SH"],
        "datetime": ["2026-11-08 09:31", "2026-11-08 09:32"],
        "amount": [100.0, 120.0],
    })
    monkeypatch.setattr(myagent_bridge, "fetch_minute_single", lambda *args, **kwargs: frame)
    monkeypatch.setattr(myagent_bridge, "forecast_amount", lambda *_args: {"status": "ok"})
    monkeypatch.setattr(myagent_bridge, "selected_minute_source", lambda: "CustomMinute")

    result = asyncio.run(myagent_bridge.volume_forecast_for_symbol(
        _request(repo), symbol="600519.SH", trade_date=date(2026, 11, 8),
    ))

    assert result["source"] == "CustomMinute分钟成交额"


def test_market_forecast_reports_selected_minute_source(monkeypatch):
    repo = SimpleNamespace(
        get_instruments_asset=lambda _asset: pl.DataFrame({"symbol": ["600519.SH"]}),
        get_minute_amount_summary=lambda *_args, **_kwargs: (pl.DataFrame(), 0),
    )
    monkeypatch.setattr(myagent_bridge, "forecast_market_amount", lambda *_args: {"status": "unavailable"})
    monkeypatch.setattr(myagent_bridge, "selected_minute_source", lambda: "CustomMinute")

    result = asyncio.run(myagent_bridge.market_volume_forecast(
        _request(repo), trade_date=date(2026, 11, 8),
    ))

    assert result["source"] == "CustomMinute全市场分钟分区"


def test_market_forecast_marks_small_partition_as_partial(monkeypatch):
    repo = SimpleNamespace(
        get_instruments_asset=lambda _asset: pl.DataFrame({"symbol": [f"600{i:03d}.SH" for i in range(200)]}),
        get_minute_amount_summary=lambda *_args, **_kwargs: (
            pl.DataFrame({"datetime": ["2026-11-08 09:31"], "amount": [100.0]}), 4,
        ),
    )
    monkeypatch.setattr(myagent_bridge, "forecast_market_amount", lambda *_args: {
        "status": "ok", "forecast_amount": 200.0,
    })
    monkeypatch.setattr(myagent_bridge, "selected_minute_source", lambda: "CustomMinute")

    result = asyncio.run(myagent_bridge.market_volume_forecast(
        _request(repo), trade_date=date(2026, 11, 8),
    ))

    assert result["status"] == "partial"
    assert result["covered_symbol_count"] == 4
    assert result["symbol_count"] == 200
    assert result["full_market"] is False
    assert result["coverage_pct"] == 2.0


def test_current_market_forecast_fails_closed_without_full_minute_capability(monkeypatch):
    repo = SimpleNamespace(get_instruments_asset=lambda _asset: pl.DataFrame({"symbol": ["600519.SH"]}))
    refresh = SimpleNamespace(capability_ok=lambda: False)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(
        repo=repo, minute_refresh=refresh,
    )))
    monkeypatch.setattr(myagent_bridge, "selected_minute_source", lambda: "TickFlow")

    result = asyncio.run(myagent_bridge.market_volume_forecast(request, trade_date=date.today()))

    assert result["status"] == "unavailable"
    assert "实时累计成交额" in result["reason"]
