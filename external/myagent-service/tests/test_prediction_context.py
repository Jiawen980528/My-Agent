from datetime import datetime, timedelta
from dataclasses import replace

from app import db, main
from app.modules import quant_news
from fastapi import HTTPException


def _use_temp_db(monkeypatch, tmp_path):
    monkeypatch.setattr(db, "settings", replace(db.settings, database_path=str(tmp_path / "test.sqlite3")))
    db.init_db()


def test_prediction_context_excludes_future_bars_and_news(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    today = datetime.now().astimezone().date().isoformat()
    with db.session() as connection:
        connection.executemany(
            "INSERT INTO quant_news_items(url,title,source,published_at,fetched_at) VALUES(?,?,?,?,?)",
            [
                ("https://example.test/past", "截点前新闻", "test", f"{today} 09:30:00", f"{today} 09:45:00"),
                ("https://example.test/future", "截点后新闻", "test", f"{today} 10:00:00", f"{today} 10:00:00"),
            ],
        )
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
    assert [row["title"] for row in result["news"]] == ["截点前新闻"]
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


def test_prediction_context_rejects_future_cutoff(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    future = (datetime.now().astimezone().replace(microsecond=0) + timedelta(minutes=5)).isoformat()
    try:
        main.quant_prediction_context(main.QuantPredictionContextRequest(
            target_kind="stock", target_key="000001.SZ", cutoff_at=future,
        ))
    except HTTPException as exc:
        assert exc.status_code == 400
        assert "不能晚于服务端当前时间" in str(exc.detail)
    else:
        raise AssertionError("future cutoff must be rejected")


def test_prediction_snapshot_save_rejects_future_cutoff(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    future = (datetime.now().astimezone().replace(microsecond=0) + timedelta(minutes=5)).isoformat()
    request = main.QuantPredictionSnapshotRequest(
        target_kind="stock", target_key="000001.SZ", target_name="测试",
        cutoff_at=future, horizon="次日收盘", generated_at=future,
        model_name="test", model_version="1", source_manifest={},
        input_snapshot={}, prediction={"text": "test"},
    )
    try:
        main.quant_prediction_create(request)
    except HTTPException as exc:
        assert exc.status_code == 400
        assert "不能晚于服务端当前时间" in str(exc.detail)
    else:
        raise AssertionError("future prediction snapshot must be rejected")


def test_shadow_preview_uses_confirmed_holdings_without_writing_records(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    db.upsert_quant_holding("159558", "半导体设备ETF", 1000, 1.2, "半导体", source="manual")
    monkeypatch.setattr(
        main.market,
        "get_tickflow_portfolio",
        lambda path, params: {"source": "TickFlow", "items": [{"symbol": "159558.SZ", "price": 1.25}]},
    )

    result = main.quant_shadow_preview()

    assert result["source"] == "TickFlow"
    assert result["items"][0]["symbol"] == "159558.SZ"
    assert result["items"][0]["unrealized_pnl"] == 50.0
    assert result["items"][0]["action"] == "观察（未生成交易信号）"
    assert db.list_quant_executions() == []


def test_shadow_sync_is_idempotent_and_stays_on_shadow_line(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    request = main.QuantShadowSyncRequest(
        symbol="159558.SZ", side="t_sell", quantity=100,
        decision_at="2026-11-29T10:00:00+08:00", price="1.25",
        note="严格上下文完整；仅影子模拟",
    )

    first = main.quant_shadow_sync(request)
    second = main.quant_shadow_sync(request)

    assert first["created"] is True
    assert second["created"] is False
    rows = db.list_quant_executions()
    assert len(rows) == 1
    assert rows[0]["line_type"] == "shadow"
    assert rows[0]["source"] == "decision-guide-auto-shadow"


def test_execution_review_summary_is_separated_by_data_line(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    shadow_id = db.save_quant_execution(
        line_type="shadow", prediction_id=None, symbol="159558.SZ", side="t_sell", quantity=100,
        decision_at="2026-11-28T09:30:00+08:00", execution_at=None, price="1.20", fee=None,
        slippage_bps=None, source="test", verified=False, note="shadow",
    )
    ordinary_id = db.save_quant_execution(
        line_type="ordinary_simulation", prediction_id=None, symbol="588080.SH", side="buy", quantity=100,
        decision_at="2026-11-28T09:31:00+08:00", execution_at=None, price="1.30", fee=None,
        slippage_bps=None, source="test", verified=False, note="ordinary",
    )
    assert db.review_quant_execution(shadow_id, {"result": "win", "pnl": "12.5"}) is True
    assert db.review_quant_execution(shadow_id, {"result": "loss", "pnl": "-99"}) is False
    assert db.review_quant_execution(ordinary_id, {"result": "loss", "pnl": "-4"}) is True

    summary = db.quant_execution_summary()
    by_line = {item["line_type"]: item for item in summary["items"]}
    assert summary["reviewed"] == 2
    assert summary["wins"] == 1
    assert by_line["shadow"]["hit_rate"] == 100.0
    assert by_line["shadow"]["pnl"] == 12.5
    assert by_line["ordinary_simulation"]["hit_rate"] == 0.0
    assert by_line["ordinary_simulation"]["pnl"] == -4.0


def test_prediction_summary_separates_accuracy_from_execution_pnl(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    for key, result in (("159558.SZ", "hit"), ("588080.SH", "miss"), ("000938.SZ", "flat")):
        prediction_id = db.save_quant_prediction(
            target_kind="stock", target_key=key, target_name=key,
            cutoff_at="2026-11-28T09:30:00+08:00", horizon="次日收盘",
            generated_at="2026-11-28T09:30:00+08:00", model_name="test", model_version="1",
            source_manifest={}, input_snapshot={}, prediction={"text": "test"},
        )
        assert db.review_quant_prediction(prediction_id, {"result": result}) is True
    summary = db.quant_prediction_summary()
    assert summary["reviewed"] == 3
    assert summary["hits"] == 1
    assert summary["hit_rate"] == 33.33


def test_prediction_context_only_reuses_reviewed_history_before_cutoff(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    monkeypatch.setattr(main.market, "get_daily_kline", lambda code, limit: {"bars": [{"date": "2026-11-20", "close": 10}]})
    for key, cutoff, result in (
        ("159558.SZ", "2026-11-20T09:30:00+08:00", "hit"),
        ("588080.SH", "2026-12-01T09:30:00+08:00", "hit"),
    ):
        prediction_id = db.save_quant_prediction(
            target_kind="stock", target_key=key, target_name=key,
            cutoff_at=cutoff, horizon="次日收盘", generated_at=cutoff,
            model_name="test", model_version="1", source_manifest={}, input_snapshot={},
            prediction={"text": key},
        )
        assert db.review_quant_prediction(prediction_id, {"result": result}) is True

    result = main.quant_prediction_context(main.QuantPredictionContextRequest(
        target_kind="stock", target_key="000001.SZ", cutoff_at="2026-11-28T09:30:00+08:00",
    ))
    assert result["future_data_excluded"] is True
    assert [row["target_key"] for row in result["learning_history"]] == ["159558.SZ"]


def test_news_review_is_append_only_and_returned_with_headlines(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    url = "https://example.test/news"
    with db.session() as connection:
        connection.execute(
            "INSERT INTO quant_news_items(url,title,source,published_at,fetched_at) VALUES(?,?,?,?,?)",
            (url, "测试新闻", "test", "2026-11-29T09:30:00+08:00", "2026-11-29T09:31:00+08:00"),
        )
    review_id = db.save_quant_news_review(url=url, symbol="159558.SZ", result="positive", observed_return_pct=1.2, note="板块同步走强")
    assert review_id > 0
    reviews = db.list_quant_news_reviews(url=url)
    assert reviews[0]["observed_return_pct"] == 1.2
    monkeypatch.setattr(quant_news, "refresh_news", lambda: {"status": "ok", "fetched": 0})
    feed = quant_news.headlines([], interval_minutes=15)
    assert feed["items"][0]["reviews"][0]["result"] == "positive"


def test_headlines_can_scope_to_an_individual_stock_without_writing_holdings(monkeypatch, tmp_path):
    _use_temp_db(monkeypatch, tmp_path)
    rows = [
        ("https://example.test/stock", "半导体设备ETF易方达获批新产品", "test", "2026-11-29T09:30:00+08:00", "2026-11-29T09:31:00+08:00"),
        ("https://example.test/market", "沪深市场成交额回升", "test", "2026-11-29T09:29:00+08:00", "2026-11-29T09:31:00+08:00"),
    ]
    with db.session() as connection:
        connection.executemany(
            "INSERT INTO quant_news_items(url,title,source,published_at,fetched_at) VALUES(?,?,?,?,?)", rows,
        )
    monkeypatch.setattr(quant_news, "refresh_news", lambda: {"status": "ok", "fetched": 0})
    feed = quant_news.headlines([], interval_minutes=15, focus_symbol="159558.SZ", focus_name="半导体设备ETF易方达")
    assert [item["url"] for item in feed["items"]] == ["https://example.test/stock"]
    assert feed["items"][0]["matched_holdings"] == ["半导体设备ETF易方达"]
    assert db.list_quant_holdings() == []
