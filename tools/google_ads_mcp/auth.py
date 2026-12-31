"""Lightweight auth helper used by the server for health-check style checks."""
from __future__ import annotations

from .config import Config, mask_cid, read_customer_id
from .gaql import stream_to_dicts
from .google_ads_client import build_client


def health_check(cfg: Config) -> dict:
    customer_id = read_customer_id(cfg)
    try:
        client = build_client(cfg)
    except Exception:  # noqa: BLE001
        return {
            "authenticated": False,
            "customer_accessible": False,
            "error": "Google Ads client setup failed.",
            "customer_id_masked": mask_cid(cfg.customer_id),
            "allow_mutate": cfg.allow_mutate,
            "require_approval": cfg.require_approval,
            "default_validate_only": cfg.default_validate_only,
        }
    # Check only the configured account, including when signed in via a manager.
    try:
        rows = stream_to_dicts(client, cfg, "SELECT customer.id FROM customer LIMIT 1")
        customer_accessible = any(
            str(row["customer"]["id"]) == customer_id for row in rows
        )
    except Exception:  # noqa: BLE001
        return {
            "authenticated": False,
            "customer_accessible": False,
            "error": "Google Ads customer access check failed.",
            "customer_id_masked": mask_cid(cfg.customer_id),
            "allow_mutate": cfg.allow_mutate,
            "require_approval": cfg.require_approval,
            "default_validate_only": cfg.default_validate_only,
        }
    return {
        "authenticated": True,
        "customer_accessible": customer_accessible,
        "customer_id_masked": mask_cid(cfg.customer_id),
        "login_customer_id_masked": mask_cid(cfg.login_customer_id) if cfg.login_customer_id else None,
        "api_version": cfg.api_version,
        "allow_mutate": cfg.allow_mutate,
        "require_approval": cfg.require_approval,
        "default_validate_only": cfg.default_validate_only,
        "max_daily_budget_delta_percent": cfg.max_daily_budget_delta_percent,
    }
