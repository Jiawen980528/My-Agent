"""受 TickFlow 登录保护的 MyAgent 量化模型桥接。"""
from __future__ import annotations

import os
import asyncio
import json
import logging
import re
import sqlite3
import time
from datetime import date, datetime, time as clock_time, timedelta
from zoneinfo import ZoneInfo
import httpx
import polars as pl
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field
from app.config import settings
from app.services import fund_flow_archive
from app.services import ptrade_replay
from app.services.decision_engine import build_decision
from app.services.kline_sync import (
    _compact_klines_to_df,
    _datetime_to_ms,
    _normalize_minute,
    fetch_minute_single,
    get_client,
    selected_minute_source,
)
from app.services.volume_forecast import forecast_amount
from app.services.market_volume_forecast import forecast_market_amount, forecast_market_amount_from_snapshot
from app.services.market_data_service import quote_snapshot
from app.services import forecast_reviews
from app.services import sector_rotation
from app.tickflow.capabilities import Cap
from app.plugins.fuyao.client import FuyaoError

router = APIRouter(prefix="/api/myagent", tags=["myagent-bridge"])

_FLOW_URL = "https://push2delay.eastmoney.com/api/qt/stock/fflow/kline/get"
_FLOW_HISTORY_URL = "https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get"
_BOARD_KLINE_URL = "https://7.push2his.eastmoney.com/api/qt/stock/kline/get"
_RANK_URL = "https://push2delay.eastmoney.com/api/qt/clist/get"
_FLOW_UT = "b2884a393a59ad64002292a3e90d46a5"
_flow_cache: dict[str, tuple[float, dict]] = {}
_flow_lock = asyncio.Lock()
_history_cache: dict[str, tuple[float, dict]] = {}
_history_lock = asyncio.Lock()
_board_catalog_cache: tuple[float, list[dict]] | None = None
_board_catalog_lock = asyncio.Lock()
_fuyao_board_catalog_cache: tuple[float, list[dict]] | None = None
_fuyao_board_catalog_lock = asyncio.Lock()
_ths_members_cache: tuple[float, list[dict], list[dict]] | None = None
_ths_members_lock = asyncio.Lock()
_THS_INDUSTRIES_URL = "https://files.688798.xyz/ths/industries.json"
_THS_CONCEPTS_URL = "https://files.688798.xyz/ths/concepts.json"

# 本地仅保存已经在项目配置/历史接口结果中核验过的板块别名和代码。
# 不填涨跌幅，也不把它当作实时目录；外部目录不可达时用于搜索和绑定，
# 绑定后的实时曲线仍必须由扶摇/合法板块行情接口返回。
_LOCAL_BOARD_CATALOG = [
    {"code": "BK1036", "name": "半导体", "pct": None},
    {"code": "BK1325", "name": "半导体材料", "pct": None},
    {"code": "BK1326", "name": "半导体设备", "pct": None},
    {"code": "BK0800", "name": "人工智能", "pct": None},
    {"code": "BK0735", "name": "计算机设备", "pct": None},
    {"code": "BK0448", "name": "通信设备", "pct": None},
    {"code": "BK1209", "name": "建筑装饰", "pct": None},
    {"code": "BK0475", "name": "银行Ⅱ", "pct": None},
    {"code": "BK0474", "name": "保险Ⅱ", "pct": None},
    {"code": "BK0427", "name": "公用事业", "pct": None},
    {"code": "000688.SH", "name": "科创50指数", "pct": None},
]


def _local_board_catalog(q: str = "") -> list[dict]:
    keyword = q.strip().casefold()
    if not keyword:
        return list(_LOCAL_BOARD_CATALOG)
    if "半导体设备材料" in keyword:
        return [item for item in _LOCAL_BOARD_CATALOG if item["code"] in {"BK1325", "BK1326"}]
    return [item for item in _LOCAL_BOARD_CATALOG if _board_keyword_match(item, keyword)]
# 排除季报/公告/预亏等事件标签，避免被误当成持仓关联行业板块。
_EVENT_BOARD_WORDS = ("季报", "年报", "中报", "首亏", "预亏", "预增", "扭亏", "公告", "减持", "增持", "重组", "摘帽")
_BOARD_SEARCH_TERMS = ("半导体", "材料", "设备", "通信", "算力", "人工智能", "芯片", "光刻胶", "先进封装", "银行", "红利", "建筑装饰")


def _is_linkable_board_name(name: str) -> bool:
    text = str(name or "").strip()
    return bool(text) and not any(word in text for word in _EVENT_BOARD_WORDS)


def _board_keyword_match(item: dict, query: str) -> bool:
    """Match names even when the provider orders compound Chinese terms differently."""
    q = "".join(str(query or "").casefold().split())
    if not q:
        return True
    haystack = "".join(f"{item.get('name', '')} {item.get('code', '')}".casefold().split())
    if q in haystack:
        return True
    terms = [term for term in _BOARD_SEARCH_TERMS if term in q]
    if len(terms) < 2:
        return False
    # “半导体设备材料” may be split by the provider into “半导体设备”
    # and “半导体材料”; return both related candidates instead of zero results.
    matched = sum(term in haystack for term in terms)
    return matched >= max(2, len(terms) - 1)


async def _fetch_ths_member_maps() -> tuple[list[dict], list[dict]]:
    """Read the user-provided THS constituent maps, without inventing prices."""
    global _ths_members_cache
    cached = _ths_members_cache
    if cached and time.monotonic() - cached[0] < 1800:
        return cached[1], cached[2]
    async with _ths_members_lock:
        cached = _ths_members_cache
        if cached and time.monotonic() - cached[0] < 1800:
            return cached[1], cached[2]
        async with httpx.AsyncClient(timeout=20.0, trust_env=False) as client:
            industry_response, concept_response = await asyncio.gather(
                client.get(_THS_INDUSTRIES_URL), client.get(_THS_CONCEPTS_URL)
            )
        industry_response.raise_for_status()
        concept_response.raise_for_status()
        industries = json.loads(industry_response.text)
        concepts = json.loads(concept_response.text)
        if not isinstance(industries, list) or not isinstance(concepts, list):
            raise ValueError("同花顺板块成分映射格式无效")
        _ths_members_cache = (time.monotonic(), industries, concepts)
        return industries, concepts


def _member_terms(code: str, name: str) -> tuple[str, ...]:
    aliases = {
        "BK1036": ("半导体",), "BK1325": ("电子化学品",),
        "BK1326": ("专用设备",), "BK0475": ("银行",),
        "BK0474": ("保险",), "BK0427": ("公用事业",),
        "BK0448": ("通信设备",), "BK0735": ("计算机设备",),
    }
    return aliases.get(code.upper(), (name.replace("Ⅱ", "").strip(),))
logger = logging.getLogger(__name__)
_ptrade_upload_times: dict[str, list[float]] = {}


class ForecastReviewIn(BaseModel):
    trade_date: str = Field(min_length=10, max_length=10)
    scope: str = Field(default="全市场", max_length=80)
    forecast_amount: float = Field(gt=0)
    forecast_low: float | None = Field(default=None, ge=0)
    forecast_high: float | None = Field(default=None, ge=0)
    current_cumulative_amount: float | None = Field(default=None, ge=0)
    as_of: str | None = Field(default=None, max_length=40)
    source: str = Field(default="未标注", max_length=120)
    method: str = Field(default="真实分钟成交额历史同期比例", max_length=200)


class ForecastResolveIn(BaseModel):
    actual_amount: float = Field(gt=0)
    note: str = Field(default="", max_length=300)


def _previous_weekdays(day: date, count: int) -> list[date]:
    result: list[date] = []
    cursor = day
    while len(result) < count:
        cursor = cursor.fromordinal(cursor.toordinal() - 1)
        if cursor.weekday() < 5:
            result.append(cursor)
    return result


@router.get("/volume-forecast")
async def volume_forecast_for_symbol(
    request: Request,
    symbol: str = Query(..., pattern=r"^\d{6}\.(SH|SZ|SS|BJ)$"),
    trade_date: date | None = Query(None),
):
    """Read real TickFlow minute amount samples and forecast full-day turnover."""
    normalized = symbol.strip().upper().replace(".SS", ".SH")
    day = trade_date or datetime.now(ZoneInfo("Asia/Shanghai")).date()
    if day > datetime.now(ZoneInfo("Asia/Shanghai")).date():
        raise HTTPException(status_code=400, detail="不能查询未来日期")
    capset = request.app.state.capabilities
    if not capset.has(Cap.KLINE_MINUTE_BY_SYMBOL):
        raise HTTPException(status_code=503, detail="分钟行情权限不可用")
    try:
        asset_type = request.app.state.repo.resolve_asset_type(normalized)
        days = [day, *_previous_weekdays(day, 5)]

        def load(selected: date) -> list[dict]:
            frame = fetch_minute_single(normalized, selected, asset_type=asset_type, capset=capset)
            return [{**row, "datetime": str(row["datetime"])} for row in frame.to_dicts()]

        rows = await asyncio.gather(*(asyncio.to_thread(load, selected) for selected in days))
        result = forecast_amount(rows[0], rows[1:])
        result["source"] = f"{selected_minute_source()}分钟成交额"
        return {
            "symbol": normalized,
            "trade_date": day.isoformat(),
            "forecast_window": "当前数据时点 → 当日收盘",
            "generated_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
            "data_is_real": True,
            **result,
        }
    except PermissionError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except (OSError, ValueError, TypeError) as exc:
        raise HTTPException(status_code=502, detail=f"分钟成交额读取失败：{type(exc).__name__}") from exc


@router.get("/market-volume-forecast")
async def market_volume_forecast(request: Request, trade_date: date | None = Query(None)):
    """Forecast full-A turnover from the persisted real minute universe.

    This endpoint intentionally does not substitute index turnover, price change,
    or synthetic bars. Missing current-day or comparable historical partitions
    produce an explicit unavailable response.
    """
    selected = trade_date or datetime.now(ZoneInfo("Asia/Shanghai")).date()
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    while selected.weekday() >= 5:
        selected = selected.fromordinal(selected.toordinal() - 1)
    if selected > today:
        raise HTTPException(status_code=400, detail="不能查询未来日期")
    repo = request.app.state.repo

    # For today's forecast, do not read a stale/partial partition after the
    # configured full-minute route has lost its capability.  Historical
    # dates may still be reviewed from complete persisted partitions, but a
    # current-day result requires the live full-minute service to be usable.
    refresh = getattr(request.app.state, "minute_refresh", None)
    if selected == today and refresh is not None and not refresh.capability_ok():
        quote_service = getattr(request.app.state, "quote_service", None)

        def snapshot_fallback() -> dict[str, Any] | None:
            if quote_service is None:
                return None
            try:
                status = quote_service.status()
                rows = quote_service.get_quotes_compat().to_dicts()
                # Daily parquet stores the same real per-stock amount in yuan.
                history_rows = repo.execute_all(
                    "SELECT date, SUM(amount) AS total FROM kline_daily "
                    "WHERE date < ? AND amount IS NOT NULL GROUP BY date "
                    "ORDER BY date DESC LIMIT 5",
                    [selected.isoformat()],
                )
                historical = [float(row[1]) for row in history_rows if row[1] is not None]
                now = datetime.now(ZoneInfo("Asia/Shanghai"))
                minutes = 0.0
                if now.time() >= clock_time(9, 30):
                    minutes = min(120.0, max(0.0, (now.hour * 60 + now.minute + now.second / 60) - 570.0))
                    if now.time() >= clock_time(13, 0):
                        minutes = 120.0 + min(120.0, max(0.0, (now.hour * 60 + now.minute + now.second / 60) - 780.0))
                progress = min(1.0, minutes / 240.0)
                if not status.get("enabled") or not status.get("running") or progress <= 0:
                    return None
                result = forecast_market_amount_from_snapshot(
                    rows, historical, progress_ratio=progress,
                    as_of=now.strftime("%H:%M"),
                    source=f"{selected_minute_source()}实时行情快照",
                )
                result["quote_age_ms"] = status.get("quote_age_ms")
                return result
            except Exception:  # noqa: BLE001
                return None

        fallback = await asyncio.to_thread(snapshot_fallback)
        if fallback is not None and fallback.get("status") == "ok":
            return {
                **fallback,
                "trade_date": selected.isoformat(),
                "forecast_window": "当前数据时点 → 当日收盘",
                "scope": "全A股票（TickFlow实时快照累计）",
                "historical_days_available": fallback.get("sample_days", 0),
                "data_is_real": True,
            }
        return {
            "status": "unavailable",
            "trade_date": selected.isoformat(),
            "forecast_window": "当前数据时点 → 当日收盘",
            "source": f"{selected_minute_source()}实时行情快照",
            "scope": "全A股票（TickFlow实时快照累计）",
            "symbol_count": 0,
            "covered_symbol_count": 0,
            "historical_days_available": 0,
            "data_is_real": True,
            "reason": "当前没有可用的全市场分钟权限，也没有足够新鲜的实时累计成交额快照。",
        }

    def load() -> tuple[list[dict], list[list[dict]], int, int]:
        instruments = repo.get_instruments_asset("stock")
        symbols = [str(value) for value in instruments["symbol"].drop_nulls().to_list()] if not instruments.is_empty() else []
        if not symbols:
            return [], [], 0, 0
        current_frame, covered = repo.get_minute_amount_summary(selected, asset_type="stock")
        current_rows = current_frame.to_dicts() if not current_frame.is_empty() else []
        historical: list[list[dict]] = []
        cursor = selected
        # 分区可能因接口限流、停牌或历史同步中断而不连续；向前扫描更宽
        # 的真实交易日窗口，最多取 5 个可用样本，避免把“缺一个分区”误判
        # 成没有历史数据。forecast_amount 仍会强制至少 3 个样本。
        for _ in range(30):
            cursor = cursor.fromordinal(cursor.toordinal() - 1)
            while cursor.weekday() >= 5:
                cursor = cursor.fromordinal(cursor.toordinal() - 1)
            frame, _ = repo.get_minute_amount_summary(cursor, asset_type="stock")
            rows = frame.to_dicts() if not frame.is_empty() else []
            if rows:
                historical.append(rows)
            if len(historical) >= 5:
                break
        return current_rows, historical, covered, len(symbols)

    try:
        current_rows, historical, covered_symbols, symbol_count = await asyncio.to_thread(load)
        result = forecast_market_amount(current_rows, historical)
        result["source"] = f"{selected_minute_source()}全市场分钟分区"
        result["forecast_window"] = "当前数据时点 → 当日收盘"
        result["generated_at"] = datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds")
        coverage_pct = round((covered_symbols / symbol_count) * 100, 2) if symbol_count else 0.0
        # The calculation can be mathematically valid while the persisted
        # minute partition only covers a small subset of the universe.  Do
        # not label that result as a full-A forecast: the dashboard must fail
        # closed instead of presenting a partial sample as market-wide data.
        full_market = bool(symbol_count and covered_symbols >= max(100, int(symbol_count * 0.8)))
        result["coverage_pct"] = coverage_pct
        result["full_market"] = full_market
        result["coverage_notice"] = (
            "分钟分区覆盖达到全市场口径，可用于全A成交额预测。"
            if full_market else
            f"分钟分区仅覆盖 {covered_symbols}/{symbol_count} 只标的，暂不可作为全A成交额预测。"
        )
        if result.get("status") == "ok" and not full_market:
            result["status"] = "partial"
        return {
            **result,
            "trade_date": selected.isoformat(),
            "scope": "全A股票（已落盘分钟分区）",
            "symbol_count": symbol_count,
            "covered_symbol_count": covered_symbols,
            "historical_days_available": len(historical),
            "data_is_real": True,
        }
    except (OSError, ValueError, TypeError) as exc:
        raise HTTPException(status_code=502, detail=f"全市场分钟成交额读取失败：{type(exc).__name__}") from exc


@router.get("/forecast-review")
def forecast_review_list() -> dict[str, object]:
    """返回预测快照及严格口径的已复盘成功率。"""
    return {"items": forecast_reviews.list_reviews(), "summary": forecast_reviews.summary()}


@router.post("/forecast-review")
def forecast_review_create(req: ForecastReviewIn) -> dict[str, object]:
    """保存一次真实预测快照；不写入行情、账户或交易表。"""
    return {"ok": True, "review": forecast_reviews.save_prediction(req.model_dump())}


@router.post("/forecast-review/{review_id}/resolve")
def forecast_review_resolve(review_id: str, req: ForecastResolveIn) -> dict[str, object]:
    review = forecast_reviews.resolve_review(review_id, req.actual_amount, note=req.note)
    if review is None:
        raise HTTPException(status_code=404, detail="预测复盘记录不存在")
    return {"ok": True, "review": review, "summary": forecast_reviews.summary()}


@router.post("/decision/assist")
async def decision_assist(request: Request):
    """Risk-first, explainable decision assistance; never places orders."""
    try:
        payload = await request.json()
        if not isinstance(payload, dict):
            raise ValueError("请求体必须为 JSON 对象")
        # 总风险预算与单股上限均由研究端显式传入；默认值对应当前个人研究口径。
        total_risk_budget = max(0.0, float(payload.pop("total_risk_budget", 10000)))
        position_risk_pct = max(0.0, min(1.0, float(payload.pop("position_risk_pct", 0.15))))
        risk_budget = min(total_risk_budget, total_risk_budget * position_risk_pct)
        # 兼容旧调用方：若显式传入 risk_budget，仍允许其作为更小的总预算。
        if "risk_budget" in payload:
            risk_budget = min(risk_budget, max(0.0, float(payload.pop("risk_budget"))))
        # API callers must opt into an explicitly non-strict research preview;
        # the default decision path requires the full market context.
        payload.setdefault("strict_context", True)
        result = build_decision(payload, risk_budget=risk_budget)
        result["total_risk_budget_yuan"] = round(total_risk_budget, 2)
        result["position_risk_pct"] = round(position_risk_pct * 100, 2)
        result["risk_budget_notice"] = f"本次单股决策上限为总预算的 {position_risk_pct * 100:.2f}%"
        return result
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/ptrade/etf-minute/import")
async def ptrade_import(request: Request):
    """Authenticated, rate-limited CSV upload; never accepts broker credentials."""
    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    recent = [t for t in _ptrade_upload_times.get(ip, []) if now - t < 60]
    if len(recent) >= 5:
        raise HTTPException(status_code=429, detail="一分钟最多上传 5 次")
    recent.append(now)
    _ptrade_upload_times[ip] = recent
    if int(request.headers.get("content-length", "0") or "0") > 300_000:
        raise HTTPException(status_code=413, detail="CSV 超过 300 KB")
    raw = await request.body()
    try:
        result = await asyncio.to_thread(ptrade_replay.save_csv, settings.data_dir, raw)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"status": "ok", **result}


@router.post("/trades/import")
async def trades_import(request: Request):
    """Import broker/manual fills into the idempotent local transaction ledger."""
    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    recent = [t for t in _ptrade_upload_times.get(f"trades:{ip}", []) if now - t < 60]
    if len(recent) >= 5:
        raise HTTPException(status_code=429, detail="一分钟最多上传 5 次")
    recent.append(now)
    _ptrade_upload_times[f"trades:{ip}"] = recent
    if int(request.headers.get("content-length", "0") or "0") > 300_000:
        raise HTTPException(status_code=413, detail="成交 CSV 超过 300 KB")
    try:
        result = await asyncio.to_thread(ptrade_replay.save_trade_csv, settings.data_dir, await request.body())
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"status": "ok", **result}


@router.get("/ptrade/etf-minute/replay")
async def ptrade_etf_replay(symbol: str = Query(...), trade_date: date | None = Query(None), source: str = Query("ptrade", pattern="^(ptrade|public)$")):
    symbol = symbol.strip().upper()
    if not __import__("re").fullmatch(r"\d{6}\.(SH|SZ|SS|BJ)", symbol):
        raise HTTPException(status_code=400, detail="证券代码格式必须为 6 位代码加交易所后缀")
    selected_date = trade_date or date.fromisoformat(ptrade_replay.TARGET_DAY)
    if source == "public":
        from app.api.indices import get_public_index_minute
        public_symbol = symbol.replace(".SS", ".SH")
        result = await get_public_index_minute(symbol=public_symbol, trade_date=selected_date)
        if result.get("display_date") != ptrade_replay.TARGET_DAY:
            return ptrade_replay.replay(symbol, [], trade_date=selected_date.isoformat())
        rows = [{"symbol": symbol, "datetime": row["datetime"].replace(" ", "T") + ":00+08:00",
                 "open": row["open"], "high": row["high"], "low": row["low"], "close": row["close"],
                 "volume": row["volume"] * 100, "amount": row["amount"], "source": "eastmoney_public_delayed"}
                for row in result["rows"] if row["datetime"][11:16] != "09:30"]
        return ptrade_replay.replay(symbol, rows, source="东方财富公开延迟行情（非PTrade）", trade_date=selected_date.isoformat(),
                                    trades=await asyncio.to_thread(ptrade_replay.load_trade_rows, settings.data_dir, symbol, selected_date.isoformat()))
    minute_rows = await asyncio.to_thread(ptrade_replay.load, settings.data_dir, symbol, selected_date.isoformat())
    trade_rows = await asyncio.to_thread(ptrade_replay.load_trade_rows, settings.data_dir, symbol, selected_date.isoformat())
    return ptrade_replay.replay(symbol, minute_rows, trade_date=selected_date.isoformat(), trades=trade_rows)


def _parse_flow(lines: list[str]) -> list[dict]:
    rows = []
    for line in lines:
        values = line.split(",")
        if len(values) < 6:
            continue
        try:
            rows.append({
                "time": values[0],
                "main": round(float(values[1]) / 1e8, 3),
                "small": round(float(values[2]) / 1e8, 3),
                "medium": round(float(values[3]) / 1e8, 3),
                "big": round(float(values[4]) / 1e8, 3),
                "super": round(float(values[5]) / 1e8, 3),
            })
        except ValueError:
            continue
    return rows


def _parse_price(lines: list[str], period: str) -> list[dict]:
    bars = []
    for line in lines:
        fields = line.split(",")
        if len(fields) < 7:
            continue
        try:
            date = fields[0]
            open_, close, high, low = (float(value) for value in fields[1:5])
            volume = float(fields[5])
            if not date.startswith("20") or min(open_, close, high, low) <= 0 or low > min(open_, close) or high < max(open_, close):
                continue
            bars.append({"time": date, "open": open_, "close": close, "high": high,
                         "low": low, "volume": volume,
                         "pct": float(fields[8]) if period == "daily" and len(fields) > 8 else None})
        except ValueError:
            continue
    return bars


def _sum_market_flows(sh: list[dict], sz: list[dict]) -> list[dict]:
    by_time: dict[str, dict] = {}
    for row in sh + sz:
        merged = by_time.setdefault(row["time"], {"time": row["time"],
            "main": 0, "super": 0, "big": 0, "medium": 0, "small": 0})
        for field in ("main", "super", "big", "medium", "small"):
            merged[field] += row[field]
    return [{field: round(value, 3) if field != "time" else value for field, value in by_time[day].items()}
            for day in sorted(by_time)]


async def _fetch_daily_flow(client: httpx.AsyncClient, secid: str, days: int) -> list[dict]:
    response = await client.get(_FLOW_HISTORY_URL, params={
        "lmt": str(days), "klt": "101", "fields1": "f1,f2,f3,f7",
        "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65",
        "secid": secid,
    })
    response.raise_for_status()
    payload = response.json()
    if payload.get("rc") != 0 or not (payload.get("data") or {}).get("klines"):
        raise ValueError(f"历史资金流接口未返回 {secid} 的数据")
    return _parse_flow(payload["data"]["klines"])


async def _fetch_board_price(client: httpx.AsyncClient, sector: str, period: str, days: int) -> tuple[str, list[dict]]:
    klt = {"daily": "101", "1m": "1", "5m": "5", "15m": "15", "30m": "30", "60m": "60"}[period]
    response = await client.get(_BOARD_KLINE_URL, params={
        "secid": f"90.{sector}", "klt": klt, "fqt": "0", "beg": "19900101" if period == "daily" else "0",
        "end": "20500101", "lmt": str(days if period == "daily" else 120),
        "fields1": "f1,f2,f3,f4,f5,f6", "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
    })
    response.raise_for_status()
    payload = response.json()
    data = payload.get("data") or {}
    if payload.get("rc") != 0 or not data.get("klines"):
        raise ValueError(f"板块 {sector} 暂无{period}行情")
    bars = _parse_price(data["klines"], period)
    return str(data.get("name") or sector), bars[-days if period == "daily" else -120:]


async def _fetch_tickflow_sector_curve(request: Request, code: str, name: str, period: str) -> dict | None:
    """Build a transparent real-minute sector curve from local TickFlow bars.

    This is an equal-weight aggregation of verified constituent minute bars,
    normalized to 100 because the aggregation has no vendor-provided absolute
    sector price. ``None`` preserves the public fallback when data is missing.
    """
    if not name or period == "daily":
        return None
    bucket = {"1m": 1, "5m": 5, "15m": 15, "30m": 30, "60m": 60}.get(period)
    if bucket is None:
        return None
    try:
        result = None
        for kind in ("concept", "industry"):
            candidate = await asyncio.to_thread(
                sector_rotation.build_sector_rotation,
                request.app.state.repo,
                kind=kind, top=5, bucket_minutes=bucket,
                series_names=[name], exclude_sectors=[], auto_rows=1, sort_by="pct",
            )
            candidate_series = candidate.get("series") or {}
            if candidate.get("status") == "ok" and name in (candidate_series.get("sectors") or []):
                result = candidate
                break
            if result is None:
                result = candidate
        if result is None:
            return None
        series = result.get("series") or {}
        names = series.get("sectors") or []
        matrix = series.get("matrix") or []
        buckets = series.get("buckets") or []
        if result.get("status") != "ok" or name not in names or not buckets:
            return await _fetch_tickflow_sector_curve_from_ths(request, code, name, period)
        values = matrix[names.index(name)]
        rows = []
        previous = None
        for stamp, raw_pct in zip(buckets, values, strict=False):
            if raw_pct is None:
                continue
            pct_value = float(raw_pct)
            close = 100.0 * (1.0 + pct_value)
            if not (close > 0 and close == close):
                continue
            rows.append({
                "time": f"{result.get('date', '')} {stamp}",
                "open": previous if previous is not None else close,
                "close": close,
                "high": max(close, previous) if previous is not None else close,
                "low": min(close, previous) if previous is not None else close,
                "volume": None,
                "pct": pct_value * 100.0,
            })
            previous = close
        if not rows:
            return await _fetch_tickflow_sector_curve_from_ths(request, code, name, period)
        return {
            "sector": code, "name": name, "period": period, "rows": rows[-120:],
            "latest_time": rows[-1]["time"],
            "fetched_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
            "stale": False, "provider": "tickflow_derived",
            "source": "TickFlow全市场分钟聚合（等权归一化，基准=100）",
            "normalized": True,
            "notice": "由真实成分股分钟行情等权聚合，非供应商独立板块指数；无成分分钟数据时自动回退公开板块行情。",
        }
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, IndexError):
        return await _fetch_tickflow_sector_curve_from_ths(request, code, name, period)


async def _fetch_tickflow_sector_curve_from_ths(request: Request, code: str, name: str, period: str) -> dict | None:
    """Use the configured THS mapping when the local dimension table is empty.

    The mapping only identifies constituents.  Prices still come from the local
    TickFlow minute repository, so this path never turns a public board quote
    or a price change into a fake fund-flow series.
    """
    bucket = {"1m": 1, "5m": 5, "15m": 15, "30m": 30, "60m": 60}.get(period)
    if bucket is None or not name:
        return None
    try:
        industries, concepts = await _fetch_ths_member_maps()
        terms = {term.casefold().replace("Ⅱ", "").strip() for term in _member_terms(code, name) if term}
        members: dict[str, str] = {}
        for dataset, field in ((industries, "industries"), (concepts, "concepts")):
            for item in dataset:
                symbol = str(item.get("symbol") or "").strip().upper()
                labels = {str(label).casefold().replace("Ⅱ", "").strip() for label in (item.get(field) or [])}
                if symbol and terms.intersection(labels):
                    members[symbol.split(".")[0]] = symbol
        symbols = list(members.values())[:500]
        if not symbols:
            logger.warning("THS/TickFlow board curve has no members for %s (%s)", code, name)
            return None
        repo = request.app.state.repo
        target = await asyncio.to_thread(repo.latest_minute_date_global)
        if target is None:
            logger.warning("THS/TickFlow board curve has no minute date for %s", code)
            return None
        bars = await asyncio.to_thread(repo.get_minute_batch, symbols, target, "stock")
        if bars is None or bars.is_empty():
            # Pro has per-symbol minuteK even when full_minute is not enabled.
            # Fetch the board constituents in the documented batch size instead
            # of silently turning a missing local cache into an Eastmoney curve.
            capset = getattr(request.app.state, "capabilities", None)
            if capset is None or not capset.has(Cap.KLINE_MINUTE_BY_SYMBOL):
                return None
            start = datetime(target.year, target.month, target.day, 9, 25, tzinfo=ZoneInfo("Asia/Shanghai"))
            end = datetime(target.year, target.month, target.day, 15, 5, tzinfo=ZoneInfo("Asia/Shanghai"))
            fetched = []
            for offset in range(0, len(symbols), 100):
                chunk = symbols[offset:offset + 100]
                raw = await asyncio.to_thread(
                    get_client().klines.batch, chunk, period="1m",
                    start_time=_datetime_to_ms(start), end_time=_datetime_to_ms(end),
                    count=10000, adjust="forward", as_dataframe=False, show_progress=False,
                )
                normalized = _normalize_minute(_compact_klines_to_df(raw), source="tickflow")
                if not normalized.is_empty():
                    fetched.append(normalized)
            if fetched:
                bars = pl.concat(fetched, how="diagonal_relaxed")
        if bars is None or bars.is_empty() or not {"symbol", "datetime", "close"}.issubset(bars.columns):
            logger.warning("THS/TickFlow board curve has no bars for %s: members=%d target=%s", code, len(symbols), target)
            return None
        bars = (
            bars.with_columns([
                pl.col("symbol").cast(pl.Utf8).str.split(".").list.first().alias("_bare"),
                pl.col("close").cast(pl.Float64),
            ])
            .filter(pl.col("_bare").is_in(list(members)))
            .drop_nulls(["datetime", "close"])
            .filter(pl.col("close").is_finite() & (pl.col("close") > 0))
        )
        if bars.is_empty():
            logger.warning("THS/TickFlow board curve bars invalid for %s: members=%d target=%s", code, len(symbols), target)
            return None
        refs = bars.group_by("_bare").agg(pl.col("close").sort_by("datetime").first().alias("_ref"))
        buckets = (
            bars.join(refs, on="_bare", how="inner")
            .with_columns([
                pl.col("datetime").dt.truncate(f"{bucket}m").alias("_bucket"),
                (pl.col("close") / pl.col("_ref") - 1.0).alias("_pct"),
            ])
            .group_by("_bucket")
            .agg(pl.col("_pct").mean().alias("_pct"))
            .sort("_bucket")
        )
        if buckets.is_empty():
            logger.warning("THS/TickFlow board curve buckets empty for %s: members=%d target=%s", code, len(symbols), target)
            return None
        rows = []
        for item in buckets.iter_rows(named=True):
            pct = float(item["_pct"])
            close = 100.0 * (1.0 + pct)
            rows.append({
                "time": item["_bucket"].strftime("%Y-%m-%d %H:%M"),
                "open": close, "close": close, "high": close, "low": close,
                "volume": None, "pct": pct * 100.0,
            })
        return {
            "sector": code, "name": name, "period": period, "rows": rows[-120:],
            "latest_time": rows[-1]["time"],
            "fetched_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
            "stale": False, "provider": "tickflow_derived",
            "source": "TickFlow分钟K + 同花顺成分映射（等权归一化，基准=100）",
            "normalized": True,
            "notice": f"真实成分 {len(symbols)} 只，曲线由 TickFlow 分钟K 等权聚合；资金流仍单独取可核验接口。",
        }
    except (OSError, httpx.HTTPError, ValueError, KeyError, TypeError, RuntimeError, AttributeError) as exc:
        logger.warning("THS/TickFlow board curve unavailable for %s (%s): %s", code, type(exc).__name__, exc)
        return None


async def _fetch_flow(client: httpx.AsyncClient, secid: str) -> list[dict]:
    response = await client.get(_FLOW_URL, params={
        "lmt": "0", "klt": "1", "fields1": "f1,f2,f3,f7",
        "fields2": "f51,f52,f53,f54,f55,f56,f57,f58", "ut": _FLOW_UT,
        "secid": secid,
    })
    response.raise_for_status()
    payload = response.json()
    if payload.get("rc") != 0 or not (payload.get("data") or {}).get("klines"):
        raise ValueError(f"资金流接口未返回 {secid} 的分时数据")
    return _parse_flow(payload["data"]["klines"])


async def _fetch_ranking(client: httpx.AsyncClient, descending: bool, limit: int = 100) -> list[dict]:
    response = await client.get(_RANK_URL, params={
        "fid": "f62", "po": "1" if descending else "0", "pz": str(limit),
        "pn": "1", "np": "1", "fltt": "2", "invt": "2", "ut": _FLOW_UT,
        "fs": "m:90+t:2", "fields": "f3,f12,f14,f62,f124",
    })
    response.raise_for_status()
    payload = response.json()
    if payload.get("rc") != 0:
        raise ValueError("板块资金榜暂不可用")
    items = (payload.get("data") or {}).get("diff") or []
    return [{
        "code": str(item.get("f12") or ""),
        "name": str(item.get("f14") or ""),
        "net_yi": round(float(item.get("f62") or 0) / 1e8, 3),
        "pct": item.get("f3"),
    } for item in items if item.get("f12") and item.get("f14")]


async def _fetch_board_catalog(client: httpx.AsyncClient) -> list[dict]:
    """Load Eastmoney industry/concept boards, not only the current top fund-flow ranks."""
    rows: dict[str, dict] = {}
    for page in range(1, 13):
        response = await client.get(_RANK_URL, params={
            "fid": "f3", "po": "1", "pz": "100", "pn": str(page), "np": "1",
            "fltt": "2", "invt": "2", "ut": _FLOW_UT,
            "fs": "m:90+t:2,m:90+t:3", "fields": "f3,f12,f14",
        })
        response.raise_for_status()
        payload = response.json()
        if payload.get("rc") != 0:
            raise ValueError("板块目录暂不可用")
        items = (payload.get("data") or {}).get("diff") or []
        for item in items:
            code, name = str(item.get("f12") or ""), str(item.get("f14") or "")
            if code.startswith("BK") and name:
                rows[code] = {"code": code, "name": name, "pct": item.get("f3")}
        if len(items) < 100:
            break
    return sorted((item for item in rows.values() if _is_linkable_board_name(item["name"])), key=lambda item: item["name"])


def _configured_fuyao_provider():
    """Return the configured Fuyao provider, without exposing credentials."""
    try:
        from app.data_providers import custom as custom_sources
        if not custom_sources.is_custom_provider("fuyao"):
            return None
        provider = custom_sources.get_provider("fuyao")
        return provider if hasattr(provider, "get_ths_index_catalog") else None
    except (ImportError, RuntimeError, TypeError, ValueError):
        return None


async def _fetch_fuyao_board_catalog() -> list[dict]:
    provider = _configured_fuyao_provider()
    if provider is None:
        return []
    rows: dict[str, dict] = {}
    for tag, kind in (("industry", "industry"), ("cn_concept", "concept")):
        items, _timestamp = await asyncio.to_thread(provider.get_ths_index_catalog, tag)
        for item in items:
            code = str(item.get("thscode") or "").strip().upper()
            name = str(item.get("name") or "").strip()
            if code and name and _is_linkable_board_name(name):
                rows[code] = {"code": code, "name": name, "type": kind, "pct": None}
    return sorted(rows.values(), key=lambda item: item["name"])


async def _fetch_fuyao_board_history(code: str, days: int) -> tuple[str, list[dict], int]:
    provider = _configured_fuyao_provider()
    if provider is None:
        raise ValueError("扶摇未配置或板块接口不可用")
    end = datetime.now(ZoneInfo("Asia/Shanghai"))
    # 扶摇只允许最近五年；按页面实际需要的 bars 取一个有余量的窗口，
    # 避免 5*366 天在闰年边界上越过供应商的严格五年限制。
    lookback_days = max(int(days) * 3, 30)
    start = end - timedelta(days=lookback_days)
    raw, timestamp = await asyncio.to_thread(
        provider.get_ths_index_history, code, int(start.timestamp() * 1000), int(end.timestamp() * 1000)
    )
    rows = []
    for row in raw:
        try:
            date_ms = int(row.get("date_ms") or 0)
            if not date_ms:
                continue
            moment = datetime.fromtimestamp(date_ms / 1000, tz=ZoneInfo("Asia/Shanghai"))
            rows.append({
                "time": moment.strftime("%Y-%m-%d"),
                "open": float(row["open_price"]), "close": float(row["close_price"]),
                "high": float(row["high_price"]), "low": float(row["low_price"]),
                "volume": float(row.get("volume") or 0),
                "amount": float(row.get("turnover") or 0),
            })
        except (KeyError, TypeError, ValueError):
            continue
    return code, rows[-days:], timestamp


async def _fetch_local_index_history(request: Request, code: str, days: int) -> list[dict]:
    """Read an exchange index/ETF from the local TickFlow-routed daily store."""
    repo = request.app.state.repo
    asset_type = repo.resolve_asset_type(code)
    if asset_type not in {"index", "etf"}:
        asset_type = "index"
    end = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    start = end - timedelta(days=5 * 366)
    frame = await asyncio.to_thread(repo.get_daily_asset, asset_type, code, start, end)
    if frame.is_empty():
        raise ValueError("本地没有该指数的TickFlow日K缓存")
    rows = []
    for row in frame.sort("date").tail(days).to_dicts():
        try:
            rows.append({
                "time": str(row["date"]), "open": float(row["open"]), "close": float(row["close"]),
                "high": float(row["high"]), "low": float(row["low"]),
                "volume": float(row.get("volume") or 0), "amount": float(row.get("amount") or 0),
            })
        except (KeyError, TypeError, ValueError):
            continue
    if not rows:
        raise ValueError("本地没有有效的TickFlow指数日K")
    return rows


@router.get("/fund-flow/sectors")
async def fund_flow_sectors(q: str = Query("", max_length=40), limit: int = Query(1200, ge=1, le=1200)):
    """Search THS industry/concept boards first, then fall back to Eastmoney BK boards."""
    # 同花顺指数代码可以脱离目录直接定位。目录未同步时也允许用户保存这个
    # 代码，但名称保持“待核验”，后续曲线仍由扶摇接口验证，绝不把代码猜成板块名称。
    direct = q.strip().upper()
    if re.fullmatch(r"\d{6}(?:\.TI)?", direct):
        code = direct if direct.endswith(".TI") else f"{direct}.TI"
        return {"items": [{"code": code, "name": f"同花顺板块 {direct[:6]}（待核验）", "pct": None}], "total": 1,
                "source": "用户输入的同花顺指数代码（待扶摇目录核验）"}
    if re.fullmatch(r"\d{6}\.(?:SH|SZ)", direct):
        return {"items": [{"code": direct, "name": direct, "pct": None}], "total": 1,
                "source": "用户输入的指数代码（待行情缓存核验）"}
    global _fuyao_board_catalog_cache
    fuyao_cached = _fuyao_board_catalog_cache
    if not fuyao_cached or time.monotonic() - fuyao_cached[0] >= 1800:
        async with _fuyao_board_catalog_lock:
            fuyao_cached = _fuyao_board_catalog_cache
            if not fuyao_cached or time.monotonic() - fuyao_cached[0] >= 1800:
                try:
                    fuyao_items = await _fetch_fuyao_board_catalog()
                    if fuyao_items:
                        _fuyao_board_catalog_cache = (time.monotonic(), fuyao_items)
                        fuyao_cached = _fuyao_board_catalog_cache
                except (OSError, ValueError, KeyError, TypeError, RuntimeError) as exc:
                    logger.info("扶摇板块目录不可用，回退东方财富: %s", type(exc).__name__)
    if fuyao_cached:
        items = fuyao_cached[1]
        keyword = q.strip().casefold()
        if keyword:
            items = [item for item in items if _board_keyword_match(item, keyword)]
            # 扶摇目录可能没有覆盖用户当前使用的同花顺/东财别名，
            # 例如“半导体设备材料”在供应商中会拆成两个目录项，或只保留
            # 对应指数代码。目录查询不能因为这种命名差异返回空结果：补充
            # 项只带已核验代码和名称，不填涨跌幅；后续曲线仍必须经过真实
            # 扶摇/合法板块行情接口核验，避免把别名伪装成实时数据。
            if not items:
                fallback = _local_board_catalog(q)
                existing = {str(item.get("code", "")).upper() for item in items}
                items = items + [item for item in fallback if str(item.get("code", "")).upper() not in existing]
        return {"items": items[:limit], "total": len(items), "source": "扶摇同花顺行业/概念目录" if not keyword or items and items[0] in fuyao_cached[1] else "扶摇目录 + 本地已核验别名"}

    global _board_catalog_cache
    cached = _board_catalog_cache
    if not cached or time.monotonic() - cached[0] >= 600:
        async with _board_catalog_lock:
            cached = _board_catalog_cache
            if not cached or time.monotonic() - cached[0] >= 600:
                try:
                    async with httpx.AsyncClient(timeout=15.0, trust_env=False) as client:
                        items = await _fetch_board_catalog(client)
                    _board_catalog_cache = (time.monotonic(), items)
                    cached = _board_catalog_cache
                except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
                    if not cached:
                        local_items = _local_board_catalog(q)
                        if local_items:
                            return {"items": local_items[:limit], "total": len(local_items),
                                    "source": "本地已核验板块别名（实时数据需板块行情权限）"}
                        raise HTTPException(status_code=502, detail=f"板块目录暂不可用：{type(exc).__name__}") from exc
    items = cached[1]
    keyword = q.strip().casefold()
    if keyword:
        items = [item for item in items if _board_keyword_match(item, keyword)]
    return {"items": items[:limit], "total": len(items), "source": "东方财富公开板块目录（扶摇不可用时兜底）"}


@router.get("/fund-flow/status")
async def fund_flow_status() -> dict[str, object]:
    """Expose board-data capability without exposing provider credentials."""
    provider = _configured_fuyao_provider()
    return {
        "fuyao_configured": provider is not None,
        "board_catalog": "fuyao" if provider is not None else "local_alias_or_eastmoney_fallback",
        "board_history": "fuyao" if provider is not None else "unavailable",
        "fund_flow": "provider_dependent",
        "message": "扶摇板块目录与历史曲线可用" if provider is not None else "请在设置→数据源配置扶摇 API Key；当前仅能搜索本地别名/使用公开兜底目录",
    }


@router.get("/fund-flow/sector-members")
async def fund_flow_sector_members(
    sector: str = Query(..., min_length=1, max_length=80),
    name: str = Query("", max_length=80),
    limit: int = Query(100, ge=1, le=500),
) -> dict[str, object]:
    """Return real THS industry/concept membership for a selected board."""
    code = sector.strip().upper()
    board_name = name.strip()
    if not board_name:
        board_name = next((row["name"] for row in _LOCAL_BOARD_CATALOG if row["code"] == code), code)
    try:
        industries, concepts = await _fetch_ths_member_maps()
    except (OSError, httpx.HTTPError, ValueError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=502, detail=f"板块成分映射暂不可用：{type(exc).__name__}") from exc
    terms = tuple(term.casefold() for term in _member_terms(code, board_name) if term)
    rows: dict[str, dict[str, object]] = {}
    for dataset, field in ((industries, "industries"), (concepts, "concepts")):
        for item in dataset:
            symbol = str(item.get("symbol") or "").strip().upper()
            stock_name = str(item.get("name") or "").strip()
            labels = [str(label).strip() for label in (item.get(field) or []) if str(label).strip()]
            if not symbol or not stock_name or not labels:
                continue
            normalized_labels = {label.casefold().replace("Ⅱ", "").strip() for label in labels}
            if not any(term in normalized_labels for term in terms):
                continue
            rows[symbol] = {"symbol": symbol, "name": stock_name, "labels": labels}
    items = sorted(rows.values(), key=lambda row: str(row["name"]))[:limit]
    return {
        "items": items,
        "total": len(rows),
        "source": "同花顺板块成分映射（files.688798.xyz）",
        "board": {"code": code, "name": board_name},
        "notice": "成分关系是真实映射；价格、涨跌和资金流需另由行情/资金流数据源提供。",
    }


@router.get("/fund-flow/sector-member-quotes")
async def fund_flow_sector_member_quotes(request: Request, sector: str = Query(..., min_length=1, max_length=80),
                                         name: str = Query("", max_length=80), limit: int = Query(100, ge=1, le=100)) -> dict[str, object]:
    """Join real TickFlow snapshots to the real constituent mapping."""
    members = await fund_flow_sector_members(sector=sector, name=name, limit=limit)
    symbols = [str(item["symbol"]) for item in members["items"]]
    if not symbols:
        return {**members, "quotes": {}, "quote_source": "unavailable"}
    try:
        capset = getattr(request.app.state, "capabilities", None)
        if capset is not None and not capset.has(Cap.QUOTE_BATCH):
            raise PermissionError("TickFlow quote.batch entitlement unavailable")
        asset_types = {symbol: request.app.state.repo.resolve_asset_type(symbol) for symbol in symbols}
        snapshot = await asyncio.to_thread(quote_snapshot, symbols, asset_types=asset_types)
        quotes = {str(item.get("symbol")): item for item in snapshot.get("items", []) if item.get("symbol")}
        return {**members, "quotes": quotes, "quote_source": snapshot.get("source", "TickFlow")}
    except Exception as exc:
        # TickFlow 无实时权限时，按项目既定路由回退到 MyAgent 的公开行情；
        # 该数据只用于显示，必须明确标注非 TickFlow/可能延迟。
        token = os.getenv("MYAGENT_ADMIN_TOKEN", "").strip()
        base_url = os.getenv("MYAGENT_BRIDGE_URL", "").strip().rstrip("/")
        if token and base_url:
            try:
                async with httpx.AsyncClient(timeout=20.0, trust_env=False) as client:
                    response = await client.get(
                        f"{base_url}/api/quant/quotes",
                        params={"symbols": ",".join(symbol.split(".")[0] for symbol in symbols)},
                        headers={"X-Admin-Token": token},
                    )
                response.raise_for_status()
                fallback = response.json()
                quotes = {}
                for item in fallback.get("items", []):
                    raw_symbol = str(item.get("symbol") or item.get("code") or "").strip().upper()
                    digits = raw_symbol.split(".")[0]
                    full_symbol = next((symbol for symbol in symbols if symbol.startswith(digits + ".")), raw_symbol)
                    if full_symbol:
                        quotes[full_symbol] = {**item, "symbol": full_symbol,
                                               "change_pct": item.get("change_pct", item.get("pct"))}
                return {**members, "quotes": quotes,
                        "quote_source": "腾讯公开行情（非TickFlow，可能延迟）",
                        "quote_reason": type(exc).__name__}
            except Exception:
                pass
        return {**members, "quotes": {}, "quote_source": "unavailable", "quote_reason": type(exc).__name__}


@router.get("/fund-flow/live")
async def fund_flow_live(sector: str | None = Query(None, max_length=32)):
    """东方财富公开延迟行情；仅 BKxxxx 有资金流接口，其他板块明确不可用。"""
    if sector and not re.fullmatch(r"BK\d{4}", sector.upper()):
        return {
            "status": "unavailable",
            "rows": [],
            "latest_time": None,
            "source": "当前资金流接口仅支持东方财富 BK 板块代码；扶摇板块资金流未提供",
        }
    sector = sector.upper() if sector else None
    key = sector or "market"
    cached = _flow_cache.get(key)
    if cached and time.monotonic() - cached[0] < 55:
        return cached[1]
    async with _flow_lock:
        cached = _flow_cache.get(key)
        if cached and time.monotonic() - cached[0] < 55:
            return cached[1]
        try:
            async with httpx.AsyncClient(timeout=12.0, trust_env=False) as client:
                if sector:
                    rows = await _fetch_flow(client, f"90.{sector}")
                else:
                    sh, sz = await asyncio.gather(
                        _fetch_flow(client, "1.000001"),
                        _fetch_flow(client, "0.399001"),
                    )
                    rows = _sum_market_flows(sh, sz)
                rank_results = await asyncio.gather(
                    _fetch_ranking(client, True), _fetch_ranking(client, False),
                    return_exceptions=True,
                )
            if not rows:
                raise ValueError("资金流接口暂无分时数据")
            now = datetime.now(ZoneInfo("Asia/Shanghai"))
            latest = rows[-1]["time"]
            in_rank = rank_results[0] if isinstance(rank_results[0], list) else []
            out_rank = rank_results[1] if isinstance(rank_results[1], list) else []
            result = {
                "mode": "sector" if sector else "market", "sector": sector,
                "sector_name": next((x["name"] for x in in_rank + out_rank if x["code"] == sector), sector) if sector else None,
                "rows": rows,
                "latest_time": latest,
                "fetched_at": now.isoformat(timespec="seconds"),
                "is_today": latest[:10] == now.date().isoformat(),
                "stale": False,
                "source": "东方财富公开延迟资金流（push2delay）",
                "inflow": in_rank, "outflow": out_rank,
            }
            _flow_cache[key] = (time.monotonic(), result)
            if result["is_today"]:
                try:
                    await asyncio.to_thread(fund_flow_archive.save_day, settings.data_dir, key, rows, result["fetched_at"])
                except (OSError, ValueError, sqlite3.Error) as exc:
                    logger.warning("fund flow archive write failed: %s", exc)
            return result
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            if cached:
                return {**cached[1], "stale": True}
            raise HTTPException(status_code=502, detail=f"资金流数据暂不可用：{type(exc).__name__}") from exc


@router.get("/fund-flow/day")
async def fund_flow_day(
    date: str = Query(..., pattern=r"^\d{4}-\d{2}-\d{2}$"),
    sector: str | None = Query(None, pattern=r"^BK\d{4}$"),
):
    """A past day's genuine archived minute curve, or today's live minute curve."""
    try:
        selected = datetime.strptime(date, "%Y-%m-%d").date()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="交易日期格式不正确") from exc
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    if selected > today:
        raise HTTPException(status_code=400, detail="不能查询未来日期")
    code = sector or "market"
    if selected == today:
        live = await fund_flow_live(sector=sector)
        if live["latest_time"][:10] == date:
            return {"status": "ok", "date": date, "sector": sector, "rows": live["rows"],
                    "latest_time": live["latest_time"], "fetched_at": live["fetched_at"],
                    "source": live["source"], "stale": live["stale"], "mode": live["mode"]}
    stored = await asyncio.to_thread(fund_flow_archive.load_day, settings.data_dir, code, date)
    if stored:
        return {"status": "ok", "date": date, "sector": sector, "rows": stored["rows"],
                "latest_time": stored["rows"][-1]["time"], "fetched_at": stored["fetched_at"],
                "source": "本机归档的东方财富分钟资金流", "stale": True,
                "mode": "sector" if sector else "market"}
    return {"status": "not_recorded", "date": date, "sector": sector, "rows": [],
            "notice": "该日没有归档的分钟资金记录；公开接口只提供最近交易日，无法从日终净额还原盘中曲线。"}


async def _archive_after_close() -> dict:
    """Once after close, retain market and the ranked industry boards for future day inspection."""
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
    fetched_at = datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds")
    saved = 0
    async with httpx.AsyncClient(timeout=12.0, trust_env=False) as client:
        sh, sz = await asyncio.gather(_fetch_flow(client, "1.000001"), _fetch_flow(client, "0.399001"))
        market_rows = _sum_market_flows(sh, sz)
        if market_rows and market_rows[-1]["time"][:10] == today:
            saved += int(await asyncio.to_thread(fund_flow_archive.save_day, settings.data_dir,
                                                   "market", market_rows, fetched_at))
        ranks = await asyncio.gather(_fetch_ranking(client, True, 16), _fetch_ranking(client, False, 16), return_exceptions=True)
        codes = list(dict.fromkeys(row["code"] for group in ranks if isinstance(group, list) for row in group))
        limit = asyncio.Semaphore(4)

        async def save_sector(code: str) -> int:
            async with limit:
                try:
                    rows = await _fetch_flow(client, f"90.{code}")
                    if rows and rows[-1]["time"][:10] == today:
                        return int(await asyncio.to_thread(fund_flow_archive.save_day, settings.data_dir,
                                                           code, rows, fetched_at))
                except (httpx.HTTPError, ValueError, OSError, sqlite3.Error) as exc:
                    logger.warning("fund flow archive skipped %s: %s", code, exc)
                return 0

        saved += sum(await asyncio.gather(*(save_sector(code) for code in codes)))
    return {"date": today, "saved_scopes": saved}


def archive_after_close() -> None:
    try:
        logger.info("fund flow archive: %s", asyncio.run(_archive_after_close()))
    except (httpx.HTTPError, ValueError, OSError, sqlite3.Error) as exc:
        logger.warning("fund flow archive failed: %s", exc)


@router.get("/fund-flow/history")
async def fund_flow_history(
    sector: str | None = Query(None, pattern=r"^BK\d{4}$"),
    days: int = Query(60, ge=10, le=120),
):
    """Completed daily fund-flow bars; the market series is Shanghai + Shenzhen by date."""
    key = f"flow:{sector or 'market'}:{days}"
    cached = _history_cache.get(key)
    if cached and time.monotonic() - cached[0] < 600:
        return cached[1]
    async with _history_lock:
        cached = _history_cache.get(key)
        if cached and time.monotonic() - cached[0] < 600:
            return cached[1]
        try:
            async with httpx.AsyncClient(timeout=15.0, trust_env=False) as client:
                if sector:
                    rows = await _fetch_daily_flow(client, f"90.{sector}", days)
                else:
                    sh, sz = await asyncio.gather(
                        _fetch_daily_flow(client, "1.000001", days),
                        _fetch_daily_flow(client, "0.399001", days),
                    )
                    rows = _sum_market_flows(sh, sz)
            if not rows:
                raise ValueError("暂无历史资金流数据")
            result = {"mode": "sector" if sector else "market", "sector": sector, "rows": rows[-days:],
                      "latest_time": rows[-1]["time"], "fetched_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
                      "stale": False, "source": "东方财富历史日资金流", "unit": "亿元"}
            _history_cache[key] = (time.monotonic(), result)
            return result
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            if cached:
                return {**cached[1], "stale": True}
            raise HTTPException(status_code=502, detail=f"历史资金流暂不可用：{type(exc).__name__}") from exc


@router.get("/fund-flow/sector-kline")
async def sector_kline(
    request: Request,
    sector: str = Query(..., pattern=r"^(?:BK\d{4}|\d{6}\.(?:TI|SH|SZ))$"),
    period: str = Query("daily", pattern=r"^(daily|1m|5m|15m|30m|60m)$"),
    days: int = Query(60, ge=10, le=120),
    name: str = Query("", max_length=80),
):
    """Use TickFlow-routed local bars for exchange indices, Fuyao for THS boards."""
    if re.fullmatch(r"\d{6}\.(?:SH|SZ)", sector.upper()):
        key = f"tickflow-kline:{sector}:{days}"
        cached = _history_cache.get(key)
        if cached and time.monotonic() - cached[0] < 300:
            return cached[1]
        if period != "daily":
            raise HTTPException(status_code=503, detail="当前指数分钟板块曲线请使用指数行情组件；板块接口仅提供日K")
        try:
            rows = await _fetch_local_index_history(request, sector.upper(), days)
            result = {"sector": sector.upper(), "name": sector.upper(), "period": "daily", "rows": rows,
                      "latest_time": rows[-1]["time"],
                      "fetched_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
                      "stale": False, "provider": "tickflow",
                      "source": "TickFlow日K缓存"}
            _history_cache[key] = (time.monotonic(), result)
            return result
        except (FuyaoError, OSError, ValueError, KeyError, TypeError, RuntimeError) as exc:
            if cached:
                return {**cached[1], "stale": True}
            raise HTTPException(status_code=502, detail=f"TickFlow指数日K暂不可用：{type(exc).__name__}") from exc

    if re.fullmatch(r"\d{6}\.TI", sector.upper()):
        if period != "daily":
            raise HTTPException(status_code=503, detail="扶摇当前仅开放板块日K；板块分钟行情尚未开放外部接口")
        key = f"fuyao-kline:{sector}:{days}"
        cached = _history_cache.get(key)
        if cached and time.monotonic() - cached[0] < 300:
            return cached[1]
        try:
            code, rows, timestamp = await _fetch_fuyao_board_history(sector.upper(), days)
            if not rows:
                raise ValueError("扶摇未返回该板块历史行情")
            board_name = code
            try:
                catalog = await _fetch_fuyao_board_catalog()
                board_name = next((str(item.get("name") or code) for item in catalog if str(item.get("code") or "").upper() == code.upper()), code)
            except (OSError, ValueError, KeyError, TypeError, RuntimeError):
                # History remains usable if the optional name lookup is down;
                # fall back to the verified provider code, never a fake label.
                pass
            result = {"sector": code, "name": board_name, "period": "daily", "rows": rows,
                      "latest_time": rows[-1]["time"],
                      "fetched_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
                      "stale": False, "provider": "fuyao",
                      "source": "扶摇同花顺行业/概念指数日K", "server_timestamp": timestamp}
            _history_cache[key] = (time.monotonic(), result)
            return result
        except (OSError, ValueError, KeyError, TypeError, RuntimeError) as exc:
            if cached:
                return {**cached[1], "stale": True}
            raise HTTPException(status_code=502, detail=f"扶摇板块日K暂不可用：{type(exc).__name__}") from exc

    if re.fullmatch(r"BK\d{4}", sector.upper()) and period != "daily":
        resolved_name = name.strip()
        if not resolved_name:
            resolved_name = next((item["name"] for item in _LOCAL_BOARD_CATALOG if item["code"] == sector.upper()), "")
        derived = await _fetch_tickflow_sector_curve(request, sector.upper(), resolved_name, period)
        if derived is not None:
            return derived

    key = f"kline:{sector}:{period}:{days if period == 'daily' else 120}"
    ttl = 45 if period != "daily" else 300
    cached = _history_cache.get(key)
    if cached and time.monotonic() - cached[0] < ttl:
        return cached[1]
    async with _history_lock:
        cached = _history_cache.get(key)
        if cached and time.monotonic() - cached[0] < ttl:
            return cached[1]
        try:
            async with httpx.AsyncClient(timeout=15.0, trust_env=False) as client:
                name, rows = await _fetch_board_price(client, sector, period, days)
            if not rows:
                raise ValueError("板块行情没有有效K线")
            result = {"sector": sector, "name": name, "period": period, "rows": rows,
                      "latest_time": rows[-1]["time"], "fetched_at": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
                      "stale": False, "provider": "eastmoney",
                      "source": "东方财富公开板块行情（可能延迟）"}
            _history_cache[key] = (time.monotonic(), result)
            return result
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            if cached:
                return {**cached[1], "stale": True}
            raise HTTPException(status_code=502, detail=f"板块K线暂不可用：{type(exc).__name__}") from exc

@router.get("/quant/tickflow/status")
async def local_tickflow_status(request: Request) -> dict[str, object]:
    """Return local TickFlow capability state without requiring MyAgent bridge auth.

    The dashboard only needs to know whether this backend can supply quotes.  A
    missing external MyAgent bridge must not turn that diagnostic into a 503.
    """
    capset = getattr(request.app.state, "capabilities", None)
    connected = bool(capset and (capset.has(Cap.QUOTE_BATCH) or capset.has(Cap.QUOTE_BY_SYMBOL)))
    return {
        "connected": connected,
        "source": "TickFlow" if connected else "未连接",
        "as_of": datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds"),
        "message": "" if connected else "TickFlow未配置可用实时行情能力；请在数据源设置中保存有效 Key",
    }


@router.get("/quant/legacy-summary")
async def legacy_myagent_summary() -> dict[str, object]:
    """Expose a safe, read-only summary of the old MyAgent archives.

    These files predate the current quant UI and include historical research and
    paper-trading experiments.  The endpoint intentionally returns metadata and
    aggregate statistics only: it never enables the old auto-paper rules and it
    never exposes credentials, raw AI prompts, or account data.
    """
    root = settings.data_dir / "user_data"

    def read_json(name: str, default: object) -> object:
        path = root / name
        try:
            with path.open("r", encoding="utf-8") as handle:
                return json.load(handle)
        except (OSError, ValueError, TypeError):
            return default

    recommendations = read_json("myagent_recommendations.json", [])
    reviews = read_json("myagent_recommendation_reviews.json", [])
    research = read_json("myagent_research_pool.json", {})
    reports = read_json("ai_stock_reports.json", [])
    if not isinstance(recommendations, list):
        recommendations = []
    if not isinstance(reviews, list):
        reviews = []
    if not isinstance(research, dict):
        research = {}
    if not isinstance(reports, list):
        reports = []

    paper_status: dict[str, int] = {}
    paper_symbols: dict[str, int] = {}
    latest: list[dict[str, object]] = []
    for record in recommendations:
        if not isinstance(record, dict):
            continue
        paper = record.get("paper_auto")
        if isinstance(paper, dict):
            status = str(paper.get("status") or "未标记")
            paper_status[status] = paper_status.get(status, 0) + 1
            symbol = str(paper.get("symbol") or "").strip()
            if symbol:
                paper_symbols[symbol] = paper_symbols.get(symbol, 0) + 1
        if len(latest) < 12:
            latest.append({
                "date": record.get("date"),
                "created_at": record.get("createdAt"),
                "stage": record.get("stage"),
                "source": record.get("source"),
                "item_count": len(record.get("items") or []) if isinstance(record.get("items"), list) else 0,
                "paper_status": paper.get("status") if isinstance(paper, dict) else None,
                "paper_symbol": paper.get("symbol") if isinstance(paper, dict) else None,
            })

    review_summary = []
    for review in reviews[:10]:
        if not isinstance(review, dict):
            continue
        summary = review.get("summary") if isinstance(review.get("summary"), dict) else {}
        review_summary.append({
            "date": review.get("date"),
            "tracked": summary.get("tracked"),
            "wins": summary.get("wins"),
            "win_rate": summary.get("win_rate"),
            "average_pct": summary.get("average_pct"),
            "best_pct": summary.get("best_pct"),
            "worst_pct": summary.get("worst_pct"),
        })

    pool_items = research.get("items") if isinstance(research.get("items"), list) else []
    pool_sources: dict[str, int] = {}
    pool_themes: dict[str, int] = {}
    for item in pool_items:
        if not isinstance(item, dict):
            continue
        for bucket, key in ((pool_sources, "source"), (pool_themes, "theme")):
            value = str(item.get(key) or "未标注")
            bucket[value] = bucket.get(value, 0) + 1

    warnings = [
        "历史资料只读展示，不会启用旧自动模拟盘规则，也不会连接券商或真实下单。",
        "历史复盘口径是推荐价与后续真实行情的对照，不等于策略命中率或实际收益。",
    ]
    if any(float(item.get("win_rate") or 0) >= 99 and float(item.get("average_pct") or 0) == 0 for item in review_summary):
        warnings.append("部分历史复盘出现高胜率但平均收益为 0 的异常口径，当前标记为待重算，不作为成功率依据。")

    return {
        "available": bool(recommendations or reviews or pool_items or reports),
        "label": "历史 MyAgent 归档（只读）",
        "recommendations": {"records": len(recommendations), "latest": latest, "paper_status": paper_status, "paper_symbols": len(paper_symbols)},
        "reviews": {"days": len(review_summary), "summary": review_summary},
        "research_pool": {"items": len(pool_items), "sources": sorted(pool_sources.items(), key=lambda item: (-item[1], item[0]))[:8], "themes": sorted(pool_themes.items(), key=lambda item: (-item[1], item[0]))[:8]},
        "ai_reports": {"count": len(reports), "symbols": sorted({str(item.get("symbol")) for item in reports if isinstance(item, dict) and item.get("symbol")})},
        "warnings": warnings,
    }


@router.api_route("/{path:path}", methods=["GET", "POST", "PUT", "DELETE"])
async def proxy_myagent(path: str, request: Request):
    if not (path.startswith("quant/") or path in {"chat", "config"}):
        return Response('{"detail":"Not Found"}', status_code=404, media_type="application/json")
    token = os.getenv("MYAGENT_ADMIN_TOKEN", "").strip()
    if not token:
        return Response('{"detail":"MyAgent bridge is not configured"}', status_code=503, media_type="application/json")
    query = str(request.url.query)
    base_url = os.getenv("MYAGENT_BRIDGE_URL", "http://myagent:8000").rstrip("/")
    url = f"{base_url}/api/{path}" + (f"?{query}" if query else "")
    body = await request.body()
    headers = {"X-Admin-Token": token}
    content_type = request.headers.get("content-type")
    if content_type:
        headers["Content-Type"] = content_type
    try:
        # This is a local service-to-service hop.  Do not inherit the user's
        # desktop HTTP proxy settings: on Windows they can route 127.0.0.1
        # through a proxy and turn a healthy MyAgent response into a 502.
        async with httpx.AsyncClient(timeout=120.0, trust_env=False) as client:
            upstream = await client.request(request.method, url, content=body, headers=headers)
        return Response(content=upstream.content, status_code=upstream.status_code,
                        media_type=upstream.headers.get("content-type", "application/json"))
    except httpx.HTTPError:
        return Response('{"detail":"MyAgent bridge unavailable"}', status_code=502, media_type="application/json")

