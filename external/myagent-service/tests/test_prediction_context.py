from datetime import datetime
from dataclasses import replace

from app import db, main


def _use_temp_db(monkeypatch, tmp_path):
    monkeypatch.setattr(db, "settings", replace(db.settings, database_path=str(tmp_path / "test.sqlite3")))
    db.init_db()


def test_prediction_context_excludes_future_bars_and_news(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    today = datetime.now().astimezone().date().isoformat()
    monkeypatch.setattr(
        main.market,
        "get_daily_kline",
        lambda code, limit: {"bars": [
            {"date": "2026-11-26", "close": 10},
            {"date": "2026-11-28", "close": 11},
            {"date": "2026-11-29", "close": 12},
        ]},
    )
    monkeypatch.setattr(
        main.market,
        "get_intraday_kline",
        lambda code, period, limit, trade_date: {"bars": [
            {"date": f"{today} 09:30:00", "close": 10.1},
            {"date": f"{today} 10:00:00", "close": 10.2},
        ]},
    )
    cutoff = f"{today}T09:45:00+08:00"
    result = main.quant_prediction_context(main.QuantPredictionContextRequest(
        target_kind="stock", target_key="000001.SZ", cutoff_at=cutoff,
    ))

    assert result["future_data_excluded"] is True
    assert result["source"] == "公开历史分时（截点过滤）"
    assert [row["close"] for row in result["bars"]] == [10.1]
    assert all(str(row.get("date", "")) <= cutoff.replace("T", " ").replace("+08:00", "")
               for row in result["bars"])


def test_prediction_context_does_not_substitute_current_data_for_board_name(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    result = main.quant_prediction_context(main.QuantPredictionContextRequest(
        target_kind="concept", target_key="半导体材料设备", cutoff_at="2026-11-28T09:30:00+08:00",
    ))

    assert result["future_data_excluded"] is True
    assert result["bars"] == []
    assert result["source"] == "unavailable"
    assert any("未用当前数据替代" in warning for warning in result["warnings"])
