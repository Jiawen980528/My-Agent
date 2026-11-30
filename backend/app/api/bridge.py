"""Internal bridge API for sharing TickFlow data with MyAgent.

This route is server-to-server only. The bridge token is never sent to the
browser and the response is deliberately scoped to the requested symbols.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import os
import re
import time
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo
from fastapi import APIRouter, HTTPException, Query, Request

from app.api.overview import market_overview
from app.api.kline import get_daily
from app.services.kline_sync import selected_minute_source, sync_daily_batch, sync_minute_batch
from app.services.portfolio_account import normalize_snapshot, unavailable
from app.tickflow.capabilities import Cap
from app.services.market_data_service import batch_completeness, freshness, minute_bars, minute_quality, quote_snapshot
from app.services.volume_forecast import forecast_amount

router = APIRouter(prefix="/api/bridge", tags=["bridge"])
_SYMBOL = re.compile(r"^\d{6}\.(SH|SZ|BJ)$")
_CN = ZoneInfo("Asia/Shanghai")
_ptrade_snapshot_times: dict[str, list[float]] = {}


def _qualified_symbol(value: str) -> str:
    """Normalize a six-digit MyAgent code for the TickFlow repository."""
    symbol = str(value or "").strip().upper().replace(".SS", ".SH")
    if "." not in symbol and len(symbol) == 6 and symbol.isdigit():
        suffix = ".SH" if symbol.startswith(("5", "6", "688")) else ".BJ" if symbol.startswith(("4", "8")) else ".SZ"
        return symbol + suffix
    return symbol


def _check_token(request: Request) -> None:
    expected = (os.getenv("TICKFLOW_BRIDGE_TOKEN") or "").strip()
    supplied = (request.headers.get("x-tickflow-bridge-token") or "").strip()
    if not expected or not supplied or not hmac.compare_digest(expected, supplied):
        raise HTTPException(status_code=401, detail="bridge unauthorized")


def _validate_ptrade_snapshot(payload: object) -> dict:
    """Validate a read-only PTrade payload without accepting credentials or commands."""
    if not isinstance(payload, dict):
        raise HTTPException(status_code=422, detail="PTrade 快照必须是 JSON 对象")
    if payload.get("read_only") is not True:
        raise HTTPException(status_code=422, detail="只接受 read_only=true 的快照")
    source = str(payload.get("source") or "").strip().lower()
    if source != "ptrade":
        raise HTTPException(status_code=422, detail="source 必须为 ptrade")
    items = payload.get("positions", [])
    if not isinstance(items, list) or len(items) > 1000:
        raise HTTPException(status_code=422, detail="positions 格式或数量无效")
    symbol_re = re.compile(r"^\d{6}\.(SH|SZ|BJ|SS)$")
    clean_positions = []
    for item in items:
        if not isinstance(item, dict):
            continue
        symbol = str(item.get("symbol") or "").strip().upper().replace(".SS", ".SH")
        if not symbol_re.fullmatch(symbol):
            continue
        clean_positions.append({
            "symbol": symbol,
            "name": str(item.get("name") or symbol)[:80],
            "quantity": item.get("quantity"),
            "available_quantity": item.get("available_quantity"),
            "cost": item.get("cost"),
            "last": item.get("last"),
            "change_pct": item.get("change_pct"),
            "market_value": item.get("market_value"),
        })
    # Only the documented read-only fields are retained. Unknown keys are dropped.
    return {
        "source": "ptrade",
        "read_only": True,
        "received_at": datetime.now(_CN).isoformat(timespec="seconds"),
        "as_of": str(payload.get("as_of") or "")[:80],
        "account": payload.get("account") if isinstance(payload.get("account"), dict) else {},
        "positions": clean_positions,
        "quotes": payload.get("quotes") if isinstance(payload.get("quotes"), list) else [],
        "blocks": payload.get("blocks") if isinstance(payload.get("blocks"), list) else [],
        "trades": payload.get("trades") if isinstance(payload.get("trades"), list) else [],
        "signals": payload.get("signals") if isinstance(payload.get("signals"), list) else [],
    }


@router.post("/ptrade/read-only")
async def ptrade_read_only_snapshot(request: Request):
    """Receive a locally collected PTrade snapshot; never places broker actions."""
    _check_token(request)
    ip = request.client.host if request.client else "unknown"
    now = time.monotonic()
    recent = [stamp for stamp in _ptrade_snapshot_times.get(ip, []) if now - stamp < 60]
    if len(recent) >= 30:
        raise HTTPException(status_code=429, detail="PTrade 快照一分钟最多上传 30 次")
    content_length = int(request.headers.get("content-length", "0") or "0")
    if content_length > 1_000_000:
        raise HTTPException(status_code=413, detail="PTrade 快照超过 1 MB")
    recent.append(now)
    _ptrade_snapshot_times[ip] = recent
    try:
        payload = _validate_ptrade_snapshot(await request.json())
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=422, detail="PTrade 快照不是有效 JSON") from exc
    # Keep this in process for the current dashboard bridge. Persistence is deliberately
    # delegated to the existing account adapter so this endpoint cannot overwrite ledgers.
    request.app.state.ptrade_read_only_snapshot = payload
    return {
        "status": "ok",
        "source": "ptrade",
        "read_only": True,
        "received_at": payload["received_at"],
        "position_count": len(payload["positions"]),
        "quote_count": len(payload["quotes"]),
        "block_count": len(payload["blocks"]),
        "signal_count": len(payload["signals"]),
    }


@router.get("/ptrade/read-only")
def get_ptrade_read_only_snapshot(request: Request):
    """Return the latest in-memory PTrade snapshot for server-side consumers."""
    _check_token(request)
    return getattr(request.app.state, "ptrade_read_only_snapshot", {
        "status": "unavailable",
        "source": "ptrade",
        "read_only": True,
        "reason": "尚未收到本机 PTrade 只读快照",
    })


@router.get("/account-status")
def account_status(request: Request):
    """Expose the read-only account-provider contract without inventing data."""
    _check_token(request)
    app = getattr(request, "app", None)
    state = getattr(app, "state", None)
    ptrade_snapshot = getattr(state, "ptrade_read_only_snapshot", None)
    if isinstance(ptrade_snapshot, dict) and ptrade_snapshot.get("source") == "ptrade":
        account = dict(ptrade_snapshot.get("account") or {})
        account["items"] = ptrade_snapshot.get("positions", [])
        return normalize_snapshot(account, source="ptrade", verified=True)
    provider = str(os.getenv("PORTFOLIO_ACCOUNT_PROVIDER") or "").strip().lower()
    if provider not in {"qmt", "ptrade", "broker_realtime"}:
        return unavailable("未配置券商只读账户适配器")
    # A provider name alone is not proof that a Windows broker adapter is alive.
    return unavailable("券商账户适配器尚未建立已核验连接", source=provider)


@router.post("/volume-forecast")
async def volume_forecast(request: Request):
    """Forecast full-day turnover from real minute amount profiles only."""
    _check_token(request)
    try:
        payload = await request.json()
        current = payload.get("current_rows", [])
        history = payload.get("historical_days", [])
        if not isinstance(current, list) or not isinstance(history, list):
            raise ValueError("current_rows 和 historical_days 必须为数组")
        return forecast_amount(current, history, source=f"{selected_minute_source()}分钟成交额")
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/context")
def shared_context(
    request: Request,
    symbols: str = Query("", max_length=400),
    days: int = Query(60, ge=20, le=200),
):
    """Return a read-only, provenance-aware market context for MyAgent AI.

    This endpoint is intentionally fail-closed: account values, quotes and
    other optional feeds are included only when their real adapter returns
    them.  Missing adapters are represented as ``unavailable`` rather than
    being inferred from prices or browser state.
    """
    _check_token(request)
    requested = []
    for raw in symbols.split(","):
        value = raw.strip().upper()
        if value and value not in requested:
            requested.append(value)
    requested = requested[:12]
    overview = market_overview(request)
    klines = []
    kline_sources: dict[str, str] = {}
    for symbol in requested:
        try:
            # MyAgent uses bare six-digit codes; TickFlow's repository uses
            # exchange-qualified symbols.
            qualified = _qualified_symbol(symbol)
            result = get_daily(request, symbol=qualified, days=days)
            # ETF/指数详情路由可能返回 200 但没有明细行；这仍然是“无数据”，
            # 不能把它标成 unlabeled 并阻断已授权 TickFlow 原始日K回退。
            if result.get("rows") or result.get("source"):
                klines.append(result)
                kline_sources[qualified] = str(result.get("source") or "unlabeled")
            else:
                raise ValueError("detail route returned no daily rows")
        except Exception:
            # One unavailable symbol must not prevent the rest of the context.
            # ETF/index detail routes can be empty while the licensed raw
            # TickFlow daily batch is available; use that read-only path
            # instead of falling through to an unrelated public source.
            try:
                # 服务器可能运行在 UTC；交易日边界必须以北京时间为准。
                end = datetime.now(_CN).date()
                start = end - timedelta(days=max(40, min(days * 2, 520)))
                frame = sync_daily_batch([qualified], start_time=datetime.combine(start, datetime.min.time(), _CN), end_time=datetime.combine(end, datetime.max.time(), _CN), batch_size=100)
                rows = frame.filter(frame["symbol"] == qualified).sort("date").tail(days).to_dicts() if not frame.is_empty() else []
                if rows:
                    for row in rows:
                        if hasattr(row.get("date"), "isoformat"):
                            row["date"] = row["date"].isoformat()
                    klines.append({"symbol": qualified, "rows": rows, "source": "TickFlow Pro"})
                    kline_sources[qualified] = "TickFlow Pro"
            except Exception:
                continue
    sources = sorted(set(kline_sources.values()))
    # Keep the AI bridge useful for the current screen as well as historical
    # analysis.  A quote failure must not make valid daily context disappear.
    quotes: dict = {"status": "unavailable", "source": "unavailable", "items": []}
    try:
        qualified_symbols = list(kline_sources) or [
            _qualified_symbol(value) for value in requested
            if _SYMBOL.fullmatch(_qualified_symbol(value))
        ]
        if qualified_symbols:
            asset_types = {
                symbol: request.app.state.repo.resolve_asset_type(symbol)
                for symbol in qualified_symbols
            }
            quotes = quote_snapshot(qualified_symbols, asset_types=asset_types)
    except Exception:
        # The bridge must still return market/daily context when the realtime
        # provider is down or the host is running without a repository.
        quotes = {"status": "unavailable", "source": "unavailable", "items": []}

    try:
        account = account_status(request)
    except Exception:
        account = unavailable("账户只读适配器不可用")

    capabilities = {
        "quotes": quotes.get("status") == "ok" or bool(quotes.get("items")),
        "daily_kline": bool(klines),
        "account": bool(account.get("verified") is True),
        "minute_kline": "通过 /portfolio-minute 或 /portfolio-minute-batch 按权限调用",
        "fund_flow": "通过 MyAgent fund-flow 接口按数据源调用；未接入时不可用",
        "orders": False,
    }
    return {
        "source": sources[0] if len(sources) == 1 else "mixed" if sources else "unavailable",
        "kline_sources": kline_sources,
        "as_of": overview.get("as_of"),
        "market": overview,
        "symbols": requested,
        "klines": klines,
        "quotes": quotes,
        "account": account,
        "capabilities": capabilities,
        "read_only": True,
    }


@router.get("/portfolio-quotes")
def portfolio_quotes(request: Request, symbols: str = Query(..., max_length=1000)):
    """Small, authenticated market snapshot for MyAgent; no account information."""
    _check_token(request)
    requested = list(dict.fromkeys(part.strip().upper().replace(".SS", ".SH") for part in symbols.split(",")))
    if not requested or len(requested) > 100 or any(not _SYMBOL.fullmatch(s) for s in requested):
        raise HTTPException(status_code=400, detail="invalid symbols")
    try:
        asset_types = {symbol: request.app.state.repo.resolve_asset_type(symbol) for symbol in requested}
        snapshot = quote_snapshot(requested, asset_types=asset_types)
    except Exception as exc:
        raise HTTPException(status_code=502, detail="TickFlow quotes unavailable") from exc
    return snapshot


@router.get("/portfolio-daily-batch")
def portfolio_daily_batch(
    request: Request,
    symbols: str = Query(..., max_length=6000),
    days: int = Query(120, ge=20, le=260),
):
    """Read-only TickFlow daily bars in the licensed batch route.

    This is intentionally separate from ``context`` (which is capped at a
    small screen-sized symbol set).  The research scanner can therefore use
    the paid daily-batch entitlement without falling back to a public source
    merely because it evaluates a larger candidate universe.
    """
    _check_token(request)
    requested = list(dict.fromkeys(
        part.strip().upper().replace(".SS", ".SH")
        for part in symbols.split(",") if part.strip()
    ))
    if not requested or len(requested) > 100 or any(not _SYMBOL.fullmatch(s) for s in requested):
        raise HTTPException(status_code=400, detail="invalid symbols or daily batch entitlement")
    capset = request.app.state.capabilities
    if not capset.has(Cap.KLINE_DAILY_BATCH):
        raise HTTPException(status_code=503, detail="日K批量权限不可用")
    limit = capset.limits(Cap.KLINE_DAILY_BATCH)
    batch_size = min(100, max(1, int((limit.batch if limit else None) or 100)))
    end = datetime.now(_CN).date()
    start = end - timedelta(days=max(40, min(days * 2, 780)))
    failures: list[str] = []
    try:
        frame = sync_daily_batch(
            requested,
            start_time=datetime.combine(start, datetime.min.time(), _CN),
            end_time=datetime.combine(end, datetime.max.time(), _CN),
            batch_size=batch_size,
            rpm=limit.rpm if limit else None,
            failed_out=failures,
        )
    except (OSError, TimeoutError, ValueError, TypeError) as exc:
        raise HTTPException(status_code=502, detail=f"TickFlow 日K批量暂不可用：{type(exc).__name__}") from exc
    grouped = {symbol: [] for symbol in requested}
    if not frame.is_empty():
        for row in frame.to_dicts():
            symbol = str(row.get("symbol") or "").upper().replace(".SS", ".SH")
            if symbol not in grouped:
                continue
            item = dict(row)
            for key in ("date", "datetime"):
                value = item.get(key)
                if hasattr(value, "isoformat"):
                    item[key] = value.isoformat()
            grouped[symbol].append(item)
    return {
        "source": "TickFlow Pro",
        "trade_date": end.isoformat(),
        "days": days,
        "data": grouped,
        "failed_symbols": failures,
        "symbol_count": len(requested),
        "covered_symbol_count": sum(bool(rows) for rows in grouped.values()),
        "read_only": True,
    }


@router.get("/portfolio-minute")
def portfolio_minute(request: Request, symbol: str, trade_date: date | None = None):
    """Read actual licensed minute bars for one stock, ETF or exchange index."""
    _check_token(request)
    symbol = symbol.strip().upper().replace(".SS", ".SH")
    if not _SYMBOL.fullmatch(symbol):
        raise HTTPException(status_code=400, detail="invalid symbol")
    day = trade_date or datetime.now(_CN).date()
    if day > datetime.now(_CN).date():
        raise HTTPException(status_code=400, detail="future date")
    capset = request.app.state.capabilities
    if not capset.has(Cap.KLINE_MINUTE_BY_SYMBOL):
        raise HTTPException(status_code=503, detail="minute entitlement unavailable")
    repo = request.app.state.repo
    kind = repo.resolve_asset_type(symbol)
    snapshot = minute_bars(symbol, day, capset=capset, asset_type=kind)
    items = snapshot["rows"]
    return {"symbol": symbol, "trade_date": day.isoformat(), "asset_type": kind,
            "source": snapshot["source"], "rows": items,
            "quality": snapshot["quality"],
            "last_market_time": snapshot["last_market_time"],
            "market_time": snapshot["market_time"], "received_at": snapshot["received_at"],
            "age_seconds": snapshot["age_seconds"], "stale": snapshot["stale"]}


@router.get("/portfolio-minute-batch")
async def portfolio_minute_batch(request: Request, symbols: str = Query(..., max_length=1000),
                                 trade_date: date | None = None):
    """Fetch minute bars in batch, or bounded single-symbol fallback when licensed."""
    _check_token(request)
    requested = list(dict.fromkeys(part.strip().upper().replace(".SS", ".SH") for part in symbols.split(",")))
    capset = request.app.state.capabilities
    batch_available = capset.has(Cap.KLINE_MINUTE_BATCH)
    single_available = capset.has(Cap.KLINE_MINUTE_BY_SYMBOL)
    if batch_available:
        limit = min(100, int(capset.limits(Cap.KLINE_MINUTE_BATCH).batch or 100))
    elif single_available:
        single_limit = int(capset.limits(Cap.KLINE_MINUTE_BY_SYMBOL).rpm or 30)
        limit = min(30, max(1, single_limit))
    else:
        raise HTTPException(status_code=503, detail="分钟行情权限不可用")
    if not requested or len(requested) > limit or any(not _SYMBOL.fullmatch(s) for s in requested):
        raise HTTPException(status_code=400, detail="invalid symbols or minute batch entitlement")
    day = trade_date or datetime.now(_CN).date()
    if day > datetime.now(_CN).date():
        raise HTTPException(status_code=400, detail="future date")
    grouped = {symbol: [] for symbol in requested}
    errors: dict[str, str] = {}
    selected_source = selected_minute_source()
    if batch_available:
        start = datetime(day.year, day.month, day.day, 9, 25, tzinfo=_CN)
        end = datetime(day.year, day.month, day.day, 15, 5, tzinfo=_CN)
        try:
            frame = await asyncio.to_thread(sync_minute_batch, requested, start_time=start, end_time=end, batch_size=limit)
        except PermissionError as exc:
            raise HTTPException(status_code=503, detail="分钟行情权限不可用") from exc
        except (OSError, TimeoutError, ValueError, TypeError) as exc:
            raise HTTPException(status_code=502, detail=f"TickFlow 分钟行情暂不可用：{type(exc).__name__}") from exc
        for row in frame.to_dicts():
            symbol = row.get("symbol")
            if symbol in grouped:
                grouped[symbol].append({**row, "datetime": str(row["datetime"]), "source": selected_source})
        source = "TickFlow Pro" if selected_source == "TickFlow" else selected_source
        request_count = 1
    else:
        async def fetch_one(symbol: str):
            try:
                asset_type = request.app.state.repo.resolve_asset_type(symbol)
                result = await asyncio.to_thread(minute_bars, symbol, day, capset=capset, asset_type=asset_type)
                return symbol, result["rows"], None
            except (OSError, PermissionError, ValueError, TypeError) as exc:
                return symbol, [], type(exc).__name__

        results = await asyncio.gather(*(fetch_one(symbol) for symbol in requested))
        for symbol, rows, error in results:
            grouped[symbol] = rows
            if error:
                errors[symbol] = error
        source = ("TickFlow（单标分钟权限回退）" if selected_source == "TickFlow"
                  else f"{selected_source}（单标分钟权限回退）")
        request_count = len(requested)
    received_at = datetime.now(_CN)
    status = {}
    quality = {}
    for symbol, rows in grouped.items():
        latest = rows[-1].get("datetime") if rows else None
        status[symbol] = freshness(latest, received_at=received_at)
        quality[symbol] = minute_quality(rows)
    completeness = batch_completeness(grouped, errors)
    return {"trade_date": day.isoformat(), "source": source, "data": grouped,
            "freshness": status, "quality": quality, "errors": errors,
            "request_count": request_count, "symbol_count": len(requested), **completeness}
