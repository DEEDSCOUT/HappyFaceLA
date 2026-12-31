"""Offline checks for the Google Ads MCP single-customer read scope."""
import os
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest


CUSTOMER = "2025550101"
DISPLAY_ID = "202-555-0101"
MANAGER = "2025550102"
QUERY = "SELECT customer.id FROM customer"


@pytest.fixture
def ads(monkeypatch, tmp_path):
    with patch.dict(os.environ, {}, clear=True), patch("dotenv.load_dotenv", return_value=False):
        from tools.google_ads_mcp import google_ads_client, server

        os.environ["GOOGLE_ADS_CUSTOMER_ID"] = DISPLAY_ID
        os.environ["GOOGLE_ADS_LOGIN_CUSTOMER_ID"] = MANAGER
        cfg = replace(server.cfg_mod.load_config(), docs_dir=tmp_path)
        monkeypatch.setattr(server, "CFG", cfg)
        build = MagicMock()
        build.return_value.get_service.return_value.search_stream.return_value = []
        monkeypatch.setattr(server, "build_client", build)
        monkeypatch.setattr(server.auth, "build_client", build)
        monkeypatch.setattr(google_ads_client, "row_to_dict", lambda row: row)
        yield server


@pytest.mark.parametrize("requested", [
    MANAGER, "202-555-0102", "2025550103", "", " ", CUSTOMER[:-1], CUSTOMER + "1",
    "20-2555-0101", "202--555-0101", "２０２５５５０１０１", CUSTOMER + "\n",
    " " + CUSTOMER, "customers/" + CUSTOMER, int(CUSTOMER), False,
])
def test_explicit_targets_refused_before_client(ads, requested):
    for tool, arg in [(ads.google_ads_gaql_query, QUERY),
                      (ads.google_ads_keyword_historical_metrics, ["synthetic"])]:
        with pytest.raises(ads.cfg_mod.CustomerScopeError) as exc:
            tool(arg, customer_id=requested)
        assert MANAGER not in str(exc.value)
        assert CUSTOMER not in str(exc.value)
    ads.build_client.assert_not_called()


@pytest.mark.parametrize("tool,args", [
    ("health_check", ()),
    ("gaql_query", (QUERY,)),
    ("account_summary", ()),
    ("campaigns", ()),
    ("campaign_diagnostics", ()),
    ("conversion_actions", ()),
    ("conversion_goals", ()),
    ("pmax_asset_groups", ()),
    ("assets", ()),
    ("locations", ()),
    ("geo_target_suggest", (["synthetic"],)),
    ("keyword_historical_metrics", (["synthetic"],)),
    ("keywords_and_negatives", ()),
    ("change_history", ()),
    ("generate_diagnostics_report", ()),
])
def test_all_reads_require_valid_configuration(ads, monkeypatch, tool, args):
    for value in ("", "202--555-0101", "２０２５５５０１０１", " " + DISPLAY_ID):
        monkeypatch.setenv("GOOGLE_ADS_CUSTOMER_ID", value)
        cfg = replace(ads.cfg_mod.load_config(), docs_dir=ads.CFG.docs_dir)
        monkeypatch.setattr(ads, "CFG", cfg)
        with pytest.raises(ads.cfg_mod.CustomerScopeError):
            getattr(ads, "google_ads_" + tool)(*args)
    ads.build_client.assert_not_called()
    assert not list(ads.CFG.docs_dir.iterdir())


def test_login_id_never_substitutes_for_missing_target(ads, monkeypatch):
    for cfg in [replace(ads.CFG, customer_id=""), replace(ads.CFG, login_customer_id="1-2")]:
        monkeypatch.setattr(ads, "CFG", cfg)
        with pytest.raises(ads.cfg_mod.CustomerScopeError):
            ads.google_ads_gaql_query(QUERY, customer_id=MANAGER)
    ads.build_client.assert_not_called()


@pytest.mark.parametrize("query", [
    "SELECT customer_client.id FROM customer_client",
    "SELECT customer_client_link.status FROM CUSTOMER_CLIENT_LINK",
    "SELECT customer_manager_link.status FROM customer_manager_link",
    QUERY + f" WHERE customer.resource_name = 'customers/{MANAGER}'",
    QUERY + " WHERE customer.resource_name = 'customers/invalid'",
    QUERY + f" WHERE customer.id = {MANAGER}",
    QUERY + f" WHERE customer.id IN ({CUSTOMER}, {MANAGER})",
    QUERY + " WHERE customer.id = 'invalid'",
])
def test_account_enumeration_and_foreign_resources_refused(ads, query):
    with pytest.raises(ads.cfg_mod.CustomerScopeError):
        ads.google_ads_gaql_query(query)
    ads.build_client.assert_not_called()
    client = ads.build_client.return_value
    with pytest.raises(ads.cfg_mod.CustomerScopeError):
        ads.gaql.stream_to_dicts(client, ads.CFG, query)
    client.get_service.assert_not_called()


@pytest.mark.parametrize("condition", [
    f"customer.id={CUSTOMER}",
    f"customer.id IN ('{CUSTOMER}')",
    f"customer.resource_name = 'customers/{CUSTOMER}'",
])
def test_gaql_accepts_filters_for_the_configured_customer(ads, condition):
    query = QUERY + " WHERE " + condition
    ads.google_ads_gaql_query(query)
    service = ads.build_client.return_value.get_service.return_value
    service.search_stream.assert_called_once_with(customer_id=CUSTOMER, query=query)


@pytest.mark.parametrize("requested", [None, CUSTOMER, DISPLAY_ID])
def test_gaql_and_per_geo_metrics_use_only_configured_target(ads, requested):
    assert ads.CFG.customer_id == CUSTOMER
    ads.google_ads_gaql_query(QUERY, customer_id=requested)
    client = ads.build_client.return_value
    service = client.get_service.return_value
    service.search_stream.assert_called_once_with(customer_id=CUSTOMER, query=QUERY)
    client.get_type.side_effect = lambda _: SimpleNamespace(keywords=[], geo_target_constants=[])
    service.generate_keyword_historical_metrics.return_value.results = []
    result = ads.google_ads_keyword_historical_metrics(
        ["synthetic"], ["geoTargetConstants/1", "geoTargetConstants/2"], customer_id=requested
    )
    calls = service.generate_keyword_historical_metrics.call_args_list
    assert [call.kwargs["request"].customer_id for call in calls] == [CUSTOMER] * 3
    assert result["customer_id_masked"] == "***0101"


def test_diagnostics_queries_stay_scoped(ads):
    client = ads.build_client.return_value
    ads.diagnostics.fetch_all(client, ads.CFG)
    calls = client.get_service.return_value.search_stream.call_args_list
    assert len(calls) == 9
    assert all(call.kwargs["customer_id"] == CUSTOMER for call in calls)


@pytest.mark.parametrize("returned", [CUSTOMER, MANAGER])
def test_health_checks_one_customer_without_enumeration(ads, returned):
    client = ads.build_client.return_value
    service = client.get_service.return_value
    service.search_stream.return_value = [SimpleNamespace(results=[{"customer": {"id": returned}}])]
    result = ads.google_ads_health_check()
    client.get_service.assert_called_once_with("GoogleAdsService")
    service.search_stream.assert_called_once_with(customer_id=CUSTOMER, query=QUERY + " LIMIT 1")
    assert result["customer_accessible"] is (returned == CUSTOMER)
    assert "accessible_customer_resource_names" not in result
    assert CUSTOMER not in str(result)
    assert MANAGER not in str(result)
