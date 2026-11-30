from app.data_providers import capabilities


def test_resolve_capability_sources_reads_detected_tier_when_omitted(monkeypatch):
    monkeypatch.setattr(capabilities, "_current_routing", lambda: {
        "daily_data_provider": "tickflow",
        "adj_factor_provider": "tickflow",
        "realtime_data_provider": "tickflow",
        "minute_data_provider": "tickflow",
        "full_minute_data_provider": "tickflow",
        "depth5_data_provider": "tickflow",
        "financial_data_provider": "tickflow",
    })
    monkeypatch.setattr(capabilities.custom_sources, "list_plugins", lambda: [])
    monkeypatch.setattr(capabilities.custom_sources, "list_sources", lambda: [])
    monkeypatch.setattr("app.tickflow.policy.base_tier_name", lambda: "pro")

    rows = {row["id"]: row for row in capabilities.resolve_capability_sources()}

    assert rows["daily"]["usable"] is True
    assert rows["realtime"]["usable"] is True
    assert rows["minute"]["usable"] is True
    assert rows["depth5"]["usable"] is True
    assert rows["financial"]["usable"] is False
    assert rows["full_minute"]["usable"] is False
