"""Run the original, byte-pinned V2 journey with compatible paid-channel labels.

The old placeholder tuple is exercised as an adverse case in campaign-contract.py.
Keep the original journey pinned. Validate both native Ads rows before passing
the unchanged GA4 commands to its complete set of GA4 assertions.
"""
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sys
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from c9consent import offline, production


def verify_destinations(commands, granted, receipt):
    if not granted:
        offline.require(not commands, "denied-commands")
        return commands
    # Only this exact Ads configuration and one immediately paired conversion
    # are additional to the original GA4 stream. No arbitrary command filter.
    offline.require(len(commands) >= 7 and commands[6] == production.ads_config(offline.PLANNER),
                    "ads-config")
    config = commands[5][2]
    fixed = {key: value for key, value in config.items() if not key.startswith("campaign_")}
    expected = {**production.ads_config(offline.PLANNER)[2], "allow_enhanced_conversions": False}
    offline.require(fixed == expected, "ga4-config")
    ga = commands[:6] + commands[7:]
    if receipt is not None:
        leads = [i for i, c in enumerate(ga) if c[:2] == ["event", offline.EVENT]]
        offline.require(len(leads) == 1 and receipt.get("conversion_eligible") is True
                        and receipt.get("persisted") is True and receipt.get("duplicate") is False, "ads-eligibility")
        index = leads[0] + 1
        offline.require(index < len(ga) and ga[index] == production.ads_conversion(receipt["lead_id"]),
                        "ads-conversion")
        del ga[index]
    offline.require(not re.search(r'AW-|"user_data"|sha256_|[0-9a-f]{64}', json.dumps(ga, default=str), re.I)
                    and all(c[1] != "conversion" and "user_data" not in c[2] for c in ga[6:]), "ads-leak")
    return ga


def main():
    path = Path("tests/api/v2-conversion.py")
    if not __debug__ or sys.argv[1:] != [path.as_posix()]:
        raise AssertionError("full-journey-required")
    if hashlib.sha256(path.read_bytes()).hexdigest() != "34d18a274deb6f1880ed706870ffb84a677fc0191aae7f5a66347c5c5dc4e991":
        raise AssertionError("unexpected-journey")
    sys.path.insert(0, str(path.resolve().parent))
    sys.argv[:] = [str(path)]
    spec = importlib.util.spec_from_file_location("paid_v2_journey", path)
    journey = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(journey)
    old = dict(utm_source="testsearch", utm_medium="testclick", utm_source_platform="testplatform")
    if not old.items() <= journey.UTMS.items():
        raise AssertionError("unexpected-input")
    journey.UTMS.update(utm_source="Google", utm_medium="cpc", utm_source_platform="Google Ads")
    from playwright.sync_api import Page
    navigate = Page.goto
    original = journey.inspect_queue

    def goto(page, url, *args, **kwargs):
        production.install_policy(page)
        return navigate(page, url, *args, **kwargs)

    def inspect(page, target, touch, granted, receipt=None):
        class GA4:
            def evaluate(self, expression, queue):
                offline.require(queue == target["queue"], "unexpected-queue")
                return verify_destinations(page.evaluate(expression, queue), granted, receipt)

        original(GA4(), target, touch, granted, receipt)

    with (patch.object(Page, "goto", goto), patch.object(journey, "documents", production.documents),
          patch.object(journey, "inspect_queue", inspect)):
        journey.main()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Preserve the journey's privacy boundary for browser and handler errors.
        code = str(exc) if type(exc) is AssertionError and re.fullmatch("[a-z-]{1,60}", str(exc)) else type(exc).__name__
        trace = exc.__traceback__
        while trace.tb_next:
            trace = trace.tb_next
        sys.exit(f"FAIL local V2 {code} line {trace.tb_lineno}")
