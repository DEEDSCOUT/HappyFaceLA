"""Current synthetic policy and destination contracts for offline production builds."""
from hashlib import sha256
from unittest.mock import patch

from . import offline

original_documents = offline.documents
POLICY = offline.ORIGIN + "/api/measurement-policy"
ADS = "AW-18170675198"
DESTINATION = ADS + "/mVU0CNSwhewcEP7_udhD"
TAG = "https://www.googletagmanager.com"
SCRIPTS = {TAG, "https://www.google.com", "https://www.googleadservices.com"}
IMAGES = SCRIPTS | {"https://googleads.g.doubleclick.net", "https://pagead2.googlesyndication.com"}


def install_policy(scope):
    """Register after the catch-all. Any mismatched request still reaches its rejection handler."""
    def serve(route):
        req = route.request
        if (req.url != POLICY or req.method != "GET" or req.resource_type != "fetch"
                or "referer" in req.headers or req.post_data is not None):
            return route.fallback()
        return route.fulfill(json={"california": False, "gpc": False}, headers={"cache-control": "no-store"})
    scope.route(POLICY, serve)


def collectors(target):
    return {target["collector"] + "/g/collect", "https://analytics.google.com/g/collect",
            "https://stats.g.doubleclick.net/g/collect", "https://ad.doubleclick.net", *IMAGES}


def documents(target):
    # Keep the historical document and consent proof byte-identical. Check
    # the current allowlist against the actual CSP served to the browser.
    with patch.object(offline, "collectors", collectors):
        files = original_documents(target)
    for data, policy in files.values():
        directives = {k: set(v) for k, *v in (item.split() for item in policy.split(";") if item.strip())}
        widget = b"data-challenge" in data and b"data-sitekey=" in data
        challenge = {"https://challenges.cloudflare.com"} if widget else set()
        scripts = {s for s in directives["script-src"] if not s.startswith("'sha256-")}
        offline.require(scripts == {"'self'", *SCRIPTS, *challenge}
                        and directives["img-src"] == {"'self'", "data:", *IMAGES}
                        and directives["frame-src"] == {TAG, *challenge}, "production-sources")
    return files


def ads_config(path, personalized=True):
    return ["config", ADS, dict(send_page_view=False, allow_google_signals=False,
                                 allow_ad_personalization_signals=personalized, allow_enhanced_conversions=True,
                                 page_location=offline.ORIGIN + path, page_referrer="", page_title="")]


def ads_conversion(lead):
    # Each of these historical V2 fixtures supplies an email and no phone.
    digest = sha256(b"fixture@example.test").hexdigest()
    return ["event", "conversion", dict(send_to=DESTINATION, transaction_id=lead,
                                        user_data={"sha256_email_address": digest})]
