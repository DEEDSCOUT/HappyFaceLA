"""Offline regression checks for the two MCP write gates. No real credentials."""

import json
import os
import secrets
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest


ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def servers():
    # Loading a server normally reads private local configuration. Keep the
    # normal server code, but provide only inert test settings to its loader.
    with patch.dict(os.environ, {"GBP_TOKEN_FILE": "unused-test-path"}, clear=True), \
            patch("dotenv.load_dotenv", return_value=False):
        from tools.gbp_mcp import server as gbp
        from tools.google_ads_mcp import server as ads
        yield gbp, ads


@pytest.fixture(params=["gbp", "ads"])
def gate(request, servers, monkeypatch):
    gbp, ads = servers
    cfg = SimpleNamespace(allow_mutate=True, require_approval=False, approval_token=None)
    if request.param == "gbp":
        monkeypatch.setattr(gbp, "CFG", cfg)
        return cfg, gbp._assert_mutate, PermissionError
    return cfg, lambda value: ads.mutations.enforce_approval(cfg, False, value), ads.mutations.MutationRefused


def test_invalid_config_cannot_approve_even_an_identical_input(gate):
    cfg, check, refused = gate
    # Include every short length, including the retired GBP (22) and Ads (29)
    # examples, without keeping copies of those phrases in the repository.
    weak = [None, "", " " * 42, "x" * 48, secrets.token_hex(8) * 3]
    for marker in ("change-me", "YOUR_APPROVAL_TOKEN", "placeholder", "replace-with"):
        weak.append(marker + secrets.token_hex(24))
    weak.extend(secrets.token_hex(16)[:length] for length in range(1, 32))
    for value in weak:
        cfg.approval_token = value
        with pytest.raises(refused):
            check(value)


def test_only_exact_private_token_can_approve(gate):
    cfg, check, refused = gate
    cfg.approval_token = secrets.token_urlsafe(32)
    for value in (None, "", " ", secrets.token_urlsafe(32), cfg.approval_token + "\n",
                  " " + cfg.approval_token, "\u2603", 123):
        with pytest.raises(refused):
            check(value)
    check(cfg.approval_token)
    cfg.approval_token = secrets.token_hex(16)
    check(cfg.approval_token)
    cfg.allow_mutate = False
    with pytest.raises(refused):
        check(cfg.approval_token)


def test_live_tools_refuse_before_credentials_or_snapshots(servers, monkeypatch):
    gbp, ads = servers
    cfg = SimpleNamespace(allow_mutate=True, require_approval=False, approval_token="")
    monkeypatch.setattr(gbp, "CFG", cfg)
    monkeypatch.setattr(ads, "CFG", cfg)
    with patch.object(gbp, "_creds") as credentials, patch.object(ads, "_client") as client, \
            patch.object(ads.mutations, "write_snapshot") as snapshot:
        with pytest.raises(PermissionError):
            gbp.gbp_reply_to_review("synthetic", "synthetic", "")
        common = {"validate_only": False, "reason": "offline test", "approval_token": ""}
        with pytest.raises(ads.mutations.MutationRefused):
            ads.google_ads_update_campaign_status(
                {**common, "campaign_name_or_id": "synthetic", "status": "PAUSED"}
            )
        with pytest.raises(ads.mutations.MutationRefused):
            ads.google_ads_apply_recommendation(
                {**common, "recommendation_resource_name": "synthetic"}
            )
        credentials.assert_not_called()
        client.assert_not_called()
        snapshot.assert_not_called()


def test_legacy_opt_out_never_approves_live_writes(servers, monkeypatch):
    gbp, ads = servers
    for prefix, server in [("GBP", gbp), ("GOOGLE_ADS", ads)]:
        monkeypatch.setenv(f"{prefix}_ALLOW_MUTATE", "true")
        monkeypatch.setenv(f"{prefix}_REQUIRE_APPROVAL", "false")
        monkeypatch.delenv(f"{prefix}_APPROVAL_TOKEN", raising=False)
        monkeypatch.setattr(server, "CFG", server.cfg_mod.load_config())
        assert server.CFG.allow_mutate is True
    with pytest.raises(PermissionError):
        gbp._assert_mutate("")
    with pytest.raises(ads.mutations.MutationRefused):
        ads.mutations.enforce_approval(ads.CFG, False, "")
    ads.mutations.enforce_approval(ads.CFG, True, None)


def test_default_configs_are_read_only(servers):
    gbp, ads = servers
    assert gbp.cfg_mod.load_config().allow_mutate is False
    assert ads.cfg_mod.load_config().allow_mutate is False
    settings = json.loads((ROOT / ".vscode/mcp.json").read_text())["servers"]
    for prefix, package, name in [("GBP", "gbp_mcp", "gbp"),
                                  ("GOOGLE_ADS", "google_ads_mcp", "google-ads")]:
        lines = (ROOT / "tools" / package / ".env.example").read_text().splitlines()
        assert f"{prefix}_ALLOW_MUTATE=false" in lines
        assert f"{prefix}_APPROVAL_TOKEN=" in lines
        env = settings[f"happyfacesla-{name}"]["env"]
        assert env[f"{prefix}_ALLOW_MUTATE"] == "false"
        assert f"{prefix}_APPROVAL_TOKEN" not in env
