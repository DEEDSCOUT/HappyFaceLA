"""Failure controls for the historical compatibility checks."""
from copy import deepcopy
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import Mock


def load(name):
    spec = spec_from_file_location(name, Path(__file__).with_name("verify-release-" + name + ".py"))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Checks(TestCase):
    def test_pipe_rejects_unpaired_logs_and_preserves_json_bytes(self):
        lines = load("planner").Responses
        issued = "hfla_handoff_v1 { outcome: 'issued', count: 1 }\n"
        claim = "hfla_handoff_v1 { outcome: 'claim', count: 1 }\n"
        receipt = '{"reply": {"conversion_permit": "synthetic", "conversion_eligible": true}}\n'
        accepted = '{"reply": {"accepted": true}}\n'
        for marker, body in [(issued, receipt), (claim, accepted), ("", '{"reply":{}}\n')]:
            self.assertEqual(lines(StringIO(marker + body)).readline(), body)
        for text in [issued + accepted, claim + receipt, issued + issued + receipt, "unrelated\n" + receipt,
                     receipt, accepted, issued, issued.replace("1 }", "2 }") + receipt]:
            with self.assertRaises((AssertionError, ValueError)):
                lines(StringIO(text)).readline()

    def test_current_config_is_exact_and_original_privacy_controls_still_apply(self):
        gate = load("consent")
        base = gate.offline
        config = dict(send_page_view=False, allow_google_signals=False, allow_ad_personalization_signals=False,
                      allow_enhanced_conversions=False, page_location=base.ORIGIN + "/", page_referrer="",
                      page_title="", campaign_source="google")
        commands = [["consent", "default", base.DENIED], ["set", "ads_data_redaction", True],
                    ["set", "url_passthrough", False], ["consent", "update", base.GRANTED],
                    ["js", "time"], ["config", "target", config], ["event", "page_view", {"send_to": "target"}]]
        self.assertEqual(gate.verify_queue(commands, "target", 0, "/"), commands[6:])
        self.assertEqual(commands[5][2]["campaign_source"], "google")
        for change in [{"campaign_source": "other"}, {"campaign_id": "extra"}, {"send_page_view": True}]:
            altered = commands[:5] + [["config", "target", {**config, **change}]] + commands[6:]
            with self.assertRaises(AssertionError):
                gate.verify_queue(altered, "target", 0, "/")
        for extra in [{"campaign_source": "google"}, {"note": "TEST-GCLID"}, {"lead_id": "unexpected"}]:
            with self.assertRaises(AssertionError):
                gate.verify_queue(commands + [["event", "probe", {"send_to": "target", **extra}]], "target", 0, "/")

    def test_policy_fixture_only_fulfills_exact_private_get(self):
        fixtures = load("consent").production
        context = Mock()
        fixtures.install_policy(context)
        url, serve = context.route.call_args.args
        self.assertEqual(url, "https://happyfacesla.com/api/measurement-policy")
        fields = dict(method="GET", resource_type="fetch", url=url, headers={}, post_data=None)
        route = Mock(request=Mock(**fields))
        serve(route)
        route.fulfill.assert_called_once_with(json={"california": False, "gpc": False},
                                              headers={"cache-control": "no-store"})
        for change in [dict(method="POST"), dict(url=url + "?test"), dict(resource_type="script"),
                       dict(headers={"referer": "synthetic"}), dict(post_data="body")]:
            route = Mock(request=Mock(**{**fields, **change}))
            serve(route)
            route.fulfill.assert_not_called()
            route.fallback.assert_called_once_with()

    def test_paid_journey_preserves_ga4_and_requires_exact_native_dispatch(self):
        gate = load("paid")
        base, fixtures = gate.offline, gate.production
        ads = fixtures.ads_config(base.PLANNER)
        ga = ["config", "target", {**ads[2], "allow_enhanced_conversions": False, "campaign_source": "Google"}]
        conversion = fixtures.ads_conversion(base.ID)
        before = [["consent", "default", base.DENIED], ["set", "ads_data_redaction", True],
                  ["set", "url_passthrough", False], ["consent", "update", base.GRANTED],
                  ["js", "time"], ga, ads, ["event", "page_view", {"send_to": "target"}]]
        quote = ["event", base.EVENT, dict(send_to="target", lead_id=base.ID, event_id=base.ID,
                                            transaction_id=base.ID, click_evidence="google_marker")]
        after = before + [quote, conversion]
        untouched = deepcopy(after)
        self.assertEqual(gate.verify_destinations([], False, None), [])
        self.assertEqual(gate.verify_destinations(before, True, None), before[:6] + before[7:])
        self.assertEqual(gate.verify_destinations(after, True, base.RECEIPT), before[:6] + before[7:] + [quote])
        self.assertEqual(after, untouched)
        for stream, granted, receipt in [
            (before, False, None), (before[:6] + before[7:], True, None), (after, True, None),
            (after, True, {**base.RECEIPT, "duplicate": True}),
            (after, True, {**base.RECEIPT, "conversion_eligible": False}),
            (after[:-1], True, base.RECEIPT), (after + [conversion], True, base.RECEIPT),
            (before + [conversion, quote], True, base.RECEIPT),
        ]:
            with self.assertRaises(AssertionError):
                gate.verify_destinations(stream, granted, receipt)
        for index, extra in [(5, dict(allow_enhanced_conversions=True)), (6, dict(campaign_source="Google")),
                             (6, dict(send_page_view=True)), (7, dict(user_data={})),
                             (8, dict(user_data=conversion[2]["user_data"])), (9, dict(send_to="wrong")),
                             (9, dict(transaction_id="wrong")), (9, dict(user_data={})),
                             (9, dict(user_data={"sha256_email_address": "0" * 64})), (9, dict(extra=True))]:
            altered = deepcopy(after)
            altered[index][2].update(extra)
            with self.assertRaises(AssertionError):
                gate.verify_destinations(altered, True, base.RECEIPT)


if __name__ == "__main__":
    main()
