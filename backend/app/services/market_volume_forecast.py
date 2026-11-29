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

