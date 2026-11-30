"""全市场真实分钟成交额聚合与预测的纯函数。"""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime
from statistics import median
from typing import Any

from app.services.volume_forecast import forecast_amount


def _stamp(value: Any) -> str:
    if isinstance(value, datetime):
        return value.isoformat(sep=" ", timespec="minutes")
    return str(value or "").strip()[:16]


def aggregate_amount_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Sum real stock-minute amounts by timestamp; never infer amount."""
    totals: defaultdict[str, float] = defaultdict(float)
    for row in rows:
        stamp = _stamp(row.get("datetime") or row.get("time"))
        try:
            amount = float(row.get("amount"))
        except (TypeError, ValueError):
            continue
        if stamp and amount >= 0:
            totals[stamp] += amount
    return [{"datetime": stamp, "amount": round(totals[stamp], 2)}
            for stamp in sorted(totals)]


def forecast_market_amount(current_rows: list[dict[str, Any]],
                           historical_days: list[list[dict[str, Any]]],
                           *, source: str = "未声明分钟数据源") -> dict[str, Any]:
    """Forecast full-market turnover from aggregated real minute amounts."""
    current = aggregate_amount_rows(current_rows)
    history = [aggregate_amount_rows(rows) for rows in historical_days]
    result = forecast_amount(current, history, source=source)
    if result.get("status") != "ok":
        return result

    def total(rows: list[dict[str, Any]]) -> float:
        return sum(float(row.get("amount") or 0) for row in rows)

    current_total = total(current)
    historical_totals = [value for value in (total(rows) for rows in history) if value > 0]
    if historical_totals and current_total > 0:
        prior = historical_totals[0]
        reference = median(historical_totals)
        result.update({
            "prior_session_amount": round(prior, 2),
            "historical_median_amount": round(reference, 2),
            "current_vs_prior_pct": round((current_total / prior - 1) * 100, 2) if prior else None,
            "current_vs_historical_median_pct": round((current_total / reference - 1) * 100, 2) if reference else None,
            "comparison_notice": "最近可用历史分区按接口返回顺序排列；缺失交易日时不冒充严格昨日。",
        })
    return result


def forecast_market_amount_from_snapshot(
    current_rows: list[dict[str, Any]],
    historical_totals: list[float],
    *,
    progress_ratio: float,
    as_of: str,
    source: str = "实时行情快照累计成交额",
) -> dict[str, Any]:
    """Forecast from real full-market snapshot cumulative amounts.

    This is the honest Pro-tier fallback when ``full_minute`` is unavailable:
    each row's ``amount`` is already the instrument's real same-day cumulative
    turnover.  The only extrapolation is the explicit trading-session elapsed
    ratio; no price, volume, or partial minute partition is substituted.
    """
    amounts: list[float] = []
    symbols: set[str] = set()
    for row in current_rows:
        try:
            value = float(row.get("amount"))
        except (TypeError, ValueError):
            continue
        if value >= 0:
            amounts.append(value)
            if row.get("symbol"):
                symbols.add(str(row["symbol"]))
    totals = []
    for value in historical_totals:
        try:
            number = float(value)
        except (TypeError, ValueError):
            continue
        if number > 0:
            totals.append(number)
    current_total = sum(amounts)
    if len(amounts) < 100 or current_total <= 0:
        return {"status": "unavailable", "reason": "实时全市场快照覆盖不足或缺少累计成交额"}
    if len(totals) < 3:
        return {"status": "unavailable", "reason": "缺少至少 3 个可比交易日的全市场成交额"}
    ratio = max(0.05, min(1.0, float(progress_ratio)))
    estimates = [current_total / ratio]
    history_mid = median(totals)
    p10 = sorted(totals)[max(0, int(len(totals) * 0.1) - 1)]
    p90 = sorted(totals)[min(len(totals) - 1, max(0, int(len(totals) * 0.9)))]
    return {
        "status": "ok",
        "as_of": as_of,
        "current_cumulative_amount": round(current_total, 2),
        "forecast_amount": round(estimates[0], 2),
        "forecast_low": round(p10, 2),
        "forecast_high": round(p90, 2),
        "range_label": "历史日成交额参考区间（P10–P90），不是预测置信区间",
        "sample_days": len(totals),
        "method": "实时快照累计成交额 / 交易时段已进行比例；区间取历史全市场日成交额分位数",
        "source": source,
        "stale": False,
        "symbol_count": len(symbols),
        "covered_symbol_count": len(symbols),
        "coverage_pct": round(len(symbols) / len(current_rows) * 100, 2) if current_rows else 0.0,
        "full_market": True,
        "coverage_notice": "使用 TickFlow 实时快照的全市场累计成交额；不是全量分钟分区。",
        "prior_session_amount": round(totals[0], 2),
        "historical_median_amount": round(history_mid, 2),
        "current_vs_prior_pct": round((current_total / ratio / totals[0] - 1) * 100, 2) if totals[0] else None,
        "current_vs_historical_median_pct": round((current_total / ratio / history_mid - 1) * 100, 2) if history_mid else None,
    }
