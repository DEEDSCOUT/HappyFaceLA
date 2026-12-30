"""Failure controls for the historical compatibility checks."""
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
from pathlib import Path
from unittest import TestCase, main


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


if __name__ == "__main__":
    main()
