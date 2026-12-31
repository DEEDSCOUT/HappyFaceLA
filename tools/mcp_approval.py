"""Shared approval policy for live MCP mutations. Never log either value."""

import hmac
import re


def approval_matches(configured: str | None, supplied: str | None) -> bool:
    """Require an exact, independently provisioned token, never a sample value."""
    if not isinstance(configured, str) or not isinstance(supplied, str):
        return False
    # Both retired repository examples are shorter than 32 characters.
    if len(configured) < 32 or not configured.isascii() or not supplied.isascii():
        return False
    if not configured.isprintable() or " " in configured:
        return False

    # Reject common template text and padding, even if it meets the length floor.
    compact = re.sub("[^a-z0-9]", "", configured.lower())
    markers = (
        "changeme", "replaceme", "replacewith", "placeholder", "example",
        "dummy", "sampletoken", "yourtoken", "yourapproval", "yoursecret",
        "insertsecret", "inserttoken", "donotuse",
    )
    if any(marker in compact for marker in markers):
        return False
    if len(set(configured)) < 8 or configured in (configured * 2)[1:-1]:
        return False
    return hmac.compare_digest(configured, supplied)
