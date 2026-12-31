"""GAQL helpers and read-only guard."""
from __future__ import annotations

import re

from .config import Config, CustomerScopeError, read_customer_id

_FORBIDDEN = {"INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "MUTATE", "ALTER"}


class GAQLGuardError(ValueError):
    pass


def assert_read_only(query: str) -> str:
    """Return cleaned query if it's a single SELECT; raise otherwise."""
    q = (query or "").strip().rstrip(";")
    if not q:
        raise GAQLGuardError("Empty query.")
    if ";" in q:
        raise GAQLGuardError("Multiple statements are not allowed.")
    tokens = set(re.findall(r"[A-Za-z_]+", q.upper()))
    if not q.upper().lstrip().startswith("SELECT"):
        raise GAQLGuardError("Only SELECT queries are allowed.")
    bad = tokens & _FORBIDDEN
    if bad:
        raise GAQLGuardError(f"Forbidden keyword(s): {sorted(bad)}")
    return q


def assert_customer_scope(cfg: Config, query: str) -> str:
    """Keep account hierarchy and foreign resource names out of scoped reads."""
    customer_id = read_customer_id(cfg)
    if re.search(r"\b(?:customer_client(?:_link)?|customer_manager_link)\b", query, re.I):
        raise CustomerScopeError("Google Ads account enumeration is disabled.")
    for match in re.finditer(r"""\bcustomers/([^/'"\s,)]*)""", query, re.I):
        read_customer_id(cfg, match.group(1))
    # A customer filter may only narrow the request to the same canonical ID.
    for clause in re.finditer(r"\b(?:WHERE|AND|OR)\s+customer\.id\b\s*", query, re.I):
        literal = rf"""(?:{customer_id}|'{customer_id}'|"{customer_id}")"""
        predicate = rf"(?:=\s*{literal}|IN\s*\(\s*{literal}\s*\))(?=\s|$)"
        if not re.match(predicate, query[clause.end():], re.I):
            raise CustomerScopeError("GAQL customer filter is outside the configured read scope.")
    return customer_id


def stream_to_dicts(client, cfg: Config, query: str) -> list[dict]:
    from .google_ads_client import row_to_dict
    customer_id = assert_customer_scope(cfg, query)
    service = client.get_service("GoogleAdsService")
    out: list[dict] = []
    for batch in service.search_stream(customer_id=customer_id, query=query):
        for row in batch.results:
            out.append(row_to_dict(row))
    return out
