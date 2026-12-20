"""Offline Pages fixtures for the controller tests and the browser rehearsal."""

import json
import ssl
import sys
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from pages_rollback import ARM, BASE_SHA, PagesRollback, RollbackError, _PagesReader


def _uuid(digit):
    return "-".join(digit * length for length in (8, 4, 4, 4, 12))


def _environ(candidate_sha="c" * 40):
    return {
        "HFLA_PAGES_ROLLBACK_ARM": ARM,
        "CLOUDFLARE_ACCOUNT_ID": "a" * 32,
        "CLOUDFLARE_API_TOKEN": "synthetic-placeholder-only",
        "HFLA_CANDIDATE_DEPLOYMENT_ID": _uuid("1"),
        "HFLA_CANDIDATE_SHA": candidate_sha,
        "HFLA_ROLLBACK_DEPLOYMENT_ID": _uuid("2"),
        "HFLA_ROLLBACK_SHA": BASE_SHA,
    }


def _deployment(pin, sha):
    return {
        "id": pin,
        "project_name": "happyfacesla",
        "project_id": _uuid("3"),
        "environment": "production",
        "production_branch": "main",
        "deployment_trigger": {"metadata": {"branch": "main", "commit_hash": sha}},
        "latest_stage": {"name": "deploy", "status": "success"},
        "uses_functions": True,
        "is_skipped": False,
        "env_vars": {
            "MAKE_CALLBACK_API_KEY": {"type": "secret_text"},
            "MAKE_CALLBACK_PROOF_KEY": {"type": "secret_text"},
            "MAKE_WEBHOOK_API_KEY": {"type": "secret_text"},
            "PHASE2A_DISPATCH_ENABLED": {"type": "plain_text"},
        },
        "d1_databases": {
            "AVAILABILITY_D1": {"id": _uuid("4")},
            "OUTCOME_MEASUREMENT_D1": {"id": _uuid("5")},
        },
    }


class _Pages:
    def __init__(self, env):
        self.candidate = _deployment(env["HFLA_CANDIDATE_DEPLOYMENT_ID"], env["HFLA_CANDIDATE_SHA"])
        self.candidate["env_vars"]["TURNSTILE_SECRET_KEY"] = {"type": "secret_text"}
        self.prior = _deployment(env["HFLA_ROLLBACK_DEPLOYMENT_ID"], BASE_SHA)
        self.project = {
            "name": "happyfacesla", "id": _uuid("3"), "production_branch": "main",
            "canonical_deployment": {"id": self.candidate["id"]},
        }
        self.path = "/accounts/" + "a" * 32 + "/pages/projects/happyfacesla"
        self.calls = []
        self.get_faults = {}
        self.sleeps = []
        self.posts = 0
        self.on_post = self.restore

    @property
    def restored(self):
        return self.project["canonical_deployment"]["id"] == self.prior["id"]

    def restore(self):
        self.project["canonical_deployment"] = {"id": self.prior["id"]}
        return {"success": True, "errors": [], "result": deepcopy(self.prior)}

    def __call__(self, method, path):
        self.calls.append((method, path))
        if method == "POST":
            self.posts += 1
            if path != self.path + "/deployments/" + _uuid("2") + "/rollback":
                raise AssertionError("Unexpected mutation target")
            return self.on_post()
        if method != "GET":
            raise AssertionError("Unexpected operation")
        if len(self.calls) in self.get_faults:
            fault = self.get_faults[len(self.calls)]
            if isinstance(fault, Exception):
                raise fault
            return fault
        data = {
            self.path: self.project,
            self.path + "/deployments/" + _uuid("1"): self.candidate,
            self.path + "/deployments/" + _uuid("2"): self.prior,
        }
        return {"success": True, "errors": [], "result": deepcopy(data[path])}


def rehearsal_guard(candidate_sha="c" * 40):
    """The rehearsal has no path to process credentials, a network, or production."""
    env = _environ(candidate_sha)
    api = _Pages(env)
    return PagesRollback.from_env(env, request=api, sleep=api.sleeps.append), api


def _baseline():
    env = _environ()
    api = _Pages(env)
    api.restore()
    api.project["deployment_configs"] = {"production": {
        key: deepcopy(api.prior[key]) for key in ("env_vars", "d1_databases")
    }}
    keys = ("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN",
            "HFLA_ROLLBACK_DEPLOYMENT_ID", "HFLA_ROLLBACK_SHA")
    return {key: env[key] for key in keys}, api


def _baseline_responses(https, api):
    response = https.return_value.getresponse.return_value
    response.status = 200
    response.read.side_effect = [
        json.dumps({"success": True, "errors": [], "result": item}).encode()
        for item in (api.prior, api.project)
    ]


class PagesRollbackTests(unittest.TestCase):
    def assert_code(self, code, operation):
        with self.assertRaises(RollbackError) as caught:
            operation()
        self.assertEqual(caught.exception.code, code)
        self.assertEqual(str(caught.exception), code)

    def test_disarmed_and_missing_settings_never_request(self):
        env = _environ()
        api = _Pages(env)
        for key in env:
            with self.subTest(key=key):
                missing = env.copy()
                del missing[key]
                with self.assertRaises(RollbackError):
                    PagesRollback.from_env(missing, request=api)
        self.assertEqual(api.calls, [])

    def test_rejects_malformed_or_swapped_pins(self):
        for key, value in [
            ("HFLA_PAGES_ROLLBACK_ARM", "true"),
            ("CLOUDFLARE_ACCOUNT_ID", "a" * 31 + "/"),
            ("CLOUDFLARE_API_TOKEN", "synthetic-placeholder\n"),
            ("HFLA_CANDIDATE_DEPLOYMENT_ID", "../preview"),
            ("HFLA_CANDIDATE_DEPLOYMENT_ID", _uuid("2")),
            ("HFLA_ROLLBACK_DEPLOYMENT_ID", "2" * 32),
            ("HFLA_CANDIDATE_SHA", "c" * 39),
            ("HFLA_CANDIDATE_SHA", BASE_SHA),
            ("HFLA_ROLLBACK_SHA", "b" * 40),
        ]:
            with self.subTest(key=key), self.assertRaises(RollbackError):
                PagesRollback.from_env({**_environ(), key: value}, request=self.fail)

    def test_preflight_required_and_never_resets_a_stop(self):
        guard, api = rehearsal_guard()
        self.assert_code("preflight_required", guard.rollback)
        self.assert_code("rollback_closed", guard.preflight)
        self.assertEqual(api.calls, [])

    @patch("pages_rollback.http.client.HTTPSConnection")
    def test_baseline_certification_reads_only_the_pinned_prior_and_project(self, https):
        env, api = _baseline()
        for settings in (env, _environ()):
            with self.subTest(armed="HFLA_PAGES_ROLLBACK_ARM" in settings):
                https.reset_mock()
                _baseline_responses(https, api)
                result = PagesRollback.certify_prior(settings)
                self.assertEqual(result, {"rollback_target_verified": True,
                                          "active_prior_verified": True, "bindings_match": True})
                self.assertTrue(all(value is True for value in result.values()))
                project = "/client/v4" + api.path
                self.assertEqual([call.args for call in https.return_value.request.call_args_list], [
                    ("GET", project + "/deployments/" + _uuid("2")), ("GET", project),
                ])
        https.reset_mock()
        reader = _PagesReader(_environ())
        self.assertFalse(hasattr(reader, "rollback"))
        self.assert_code("invalid_pages_method", lambda: reader._request("POST", api.path))
        https.assert_not_called()

    @patch("pages_rollback.http.client.HTTPSConnection")
    def test_baseline_requires_only_the_four_valid_prior_settings(self, https):
        env, _ = _baseline()
        self.assertEqual(len(env), 4)
        for key in env:
            with self.subTest(key=key), self.assertRaises(RollbackError):
                PagesRollback.certify_prior({k: v for k, v in env.items() if k != key})
        self.assert_code("invalid_rollback_target", lambda: PagesRollback.certify_prior(
            {**env, "HFLA_ROLLBACK_SHA": "d" * 40}))
        https.assert_not_called()

    @patch("pages_rollback.http.client.HTTPSConnection")
    def test_baseline_refuses_wrong_target_or_unverified_bindings(self, https):
        for field, value, code in [
            (("prior", "id"), _uuid("1"), "deployment_mismatch"),
            (("prior", "environment"), "preview", "deployment_mismatch"),
            (("prior", "latest_stage", "status"), "failure", "deployment_not_successful"),
            (("prior", "deployment_trigger", "metadata", "commit_hash"), "f" * 40,
             "deployment_source_mismatch"),
            (("project", "canonical_deployment", "id"), _uuid("1"), "active_deployment_drift"),
            (("project", "production_branch"), "dev", "project_mismatch"),
            (("project", "deployment_configs"), {}, "missing_production_config"),
            (("production", "env_vars"), {}, "invalid_env_bindings"),
            (("production", "env_vars", "EXTRA"), {"type": "plain_text"}, "binding_drift"),
            (("production", "d1_databases", "AVAILABILITY_D1", "id"), _uuid("8"), "binding_drift"),
        ]:
            with self.subTest(field=field):
                env, api = _baseline()
                parent = {"prior": api.prior, "project": api.project,
                          "production": api.project["deployment_configs"]["production"]}
                for key in field[:-1]:
                    parent = parent[key]
                parent[field[-1]] = value
                https.reset_mock()
                _baseline_responses(https, api)
                self.assert_code(code, lambda: PagesRollback.certify_prior(env))
                calls = https.return_value.request.call_args_list
                self.assertEqual([call.args[0] for call in calls], ["GET"] * (1 if field[0] == "prior" else 2))

    def test_periodic_transport_failure_allows_only_a_fresh_rollback_check(self):
        for call in (4, 5, 6):
            with self.subTest(failed_get=call):
                guard, api = rehearsal_guard()
                guard.preflight()
                api.get_faults[call] = TimeoutError("untrusted transport data")
                self.assert_code("pages_request_failed", guard.preflight)
                self.assert_code("rollback_closed", guard.preflight)
                self.assertEqual(len(api.calls), call)
                self.assertTrue(guard.rollback()["restored"])
                self.assertEqual(api.calls[call:call + 3], api.calls[:3])
                self.assertEqual(api.calls[call + 3], ("POST", api.calls[0][1] + "/rollback"))
                self.assert_code("rollback_closed", guard.rollback)
                self.assertEqual(api.posts, 1)

    def test_read_failure_without_snapshot_or_after_recheck_never_posts(self):
        guard, api = rehearsal_guard()
        api.get_faults[3] = TimeoutError()
        self.assert_code("pages_request_failed", guard.preflight)
        self.assert_code("rollback_closed", guard.rollback)
        self.assertEqual(api.posts, 0)

        for fault, code in [
            (ConnectionResetError(), "pages_request_failed"),
            ({"success": False}, "pages_request_rejected"),
            ({"success": True, "result": None}, "invalid_pages_response"),
        ]:
            with self.subTest(code=code):
                guard, api = rehearsal_guard()
                guard.preflight()
                api.get_faults = {4: TimeoutError(), 7: fault}
                self.assert_code("pages_request_failed", guard.preflight)
                self.assert_code(code, guard.rollback)
                self.assert_code("rollback_closed", guard.preflight)
                self.assert_code("rollback_closed", guard.rollback)
                self.assertEqual(len(api.calls), 7)
                self.assertEqual(api.posts, 0)

    def test_drift_during_periodic_or_recovery_read_is_permanent(self):
        for transient in (True, False):
            for target in ("prior", "candidate", "project"):
                with self.subTest(transient=transient, target=target):
                    guard, api = rehearsal_guard()
                    guard.preflight()
                    if transient:
                        api.get_faults[4] = TimeoutError()
                        self.assert_code("pages_request_failed", guard.preflight)
                    record = getattr(api, target)
                    original = deepcopy(record)
                    if target == "project":
                        record["canonical_deployment"]["id"] = _uuid("9")
                        code = "active_deployment_drift"
                    else:
                        record["env_vars"]["EXTRA"] = {"type": "plain_text"}
                        code = "deployment_drift"
                    if target == "prior":
                        api.get_faults[len(api.calls) + 2] = TimeoutError()
                    self.assert_code(code, guard.rollback if transient else guard.preflight)
                    setattr(api, target, original)
                    self.assert_code("rollback_closed", guard.rollback)
                    self.assert_code("rollback_closed", guard.preflight)
                    self.assertEqual(api.posts, 0)

    def test_non_transport_errors_do_not_grant_a_recheck(self):
        for fault, code in [
            (ValueError("untrusted data"), "pages_request_failed"),
            (ssl.SSLCertVerificationError(), "pages_request_failed"),
            (PermissionError(), "pages_request_failed"),
            ({"success": False}, "pages_request_rejected"),
            ({"success": True, "result": None}, "invalid_pages_response"),
        ]:
            with self.subTest(code=code):
                guard, api = rehearsal_guard()
                guard.preflight()
                api.get_faults[5] = fault
                self.assert_code(code, guard.preflight)
                self.assert_code("rollback_closed", guard.rollback)
                self.assertEqual(api.posts, 0)

    def test_exact_request_sequence_and_single_use(self):
        guard, api = rehearsal_guard()
        self.assertEqual(guard.preflight(), {"candidate_verified": True, "rollback_target_verified": True})
        self.assertFalse(api.restored)
        self.assertEqual(api.posts, 0)
        self.assertEqual(guard.rollback(), {"restored": True, "acknowledged": True,
                                            "bindings_match": True, "readbacks": 1})
        self.assert_code("rollback_closed", guard.rollback)
        self.assert_code("rollback_closed", guard.preflight)
        self.assertTrue(api.restored)
        self.assertEqual(api.posts, 1)
        prior = api.path + "/deployments/" + _uuid("2")
        candidate = api.path + "/deployments/" + _uuid("1")
        self.assertEqual(api.calls, [
            ("GET", prior), ("GET", candidate), ("GET", api.path),
            ("GET", prior), ("GET", candidate), ("GET", api.path),
            ("POST", prior + "/rollback"),
            ("GET", api.path), ("GET", prior), ("GET", api.path),
        ])

    def test_deployments_must_be_exact_production_releases(self):
        for target in ("prior", "candidate"):
            for key, value in [
                ("environment", "preview"),
                ("id", _uuid("6")),
                ("project_id", _uuid("9")),
                ("account_id", "f" * 32),
                ("project_name", "other"),
                ("production_branch", "other"),
                ("uses_functions", False),
                ("is_skipped", True),
                ("latest_stage", {"status": "success", "name": "build"}),
                ("latest_stage", {"status": "failure", "name": "deploy"}),
                ("deployment_trigger", {"metadata": {"branch": "preview", "commit_hash": BASE_SHA}}),
                ("deployment_trigger", {"metadata": {"branch": "main", "commit_hash": "f" * 40}}),
                ("deployment_trigger", None),
                ("env_vars", {}),
                ("d1_databases", {}),
            ]:
                with self.subTest(target=target, key=key):
                    guard, api = rehearsal_guard()
                    getattr(api, target)[key] = value
                    with self.assertRaises(RollbackError):
                        guard.preflight()
                    self.assert_code("rollback_closed", guard.rollback)
                    self.assertEqual(api.posts, 0)

    def test_second_check_stops_on_project_or_canonical_drift(self):
        for key, value in [
            ("id", _uuid("9")), ("name", "other"), ("production_branch", "dev"),
            ("account_id", "b" * 32), ("canonical_deployment", None),
            ("canonical_deployment", {"id": _uuid("2")}),
            ("canonical_deployment", {"id": _uuid("8")}),
            ("canonical_deployment", {"id": _uuid("1"), "environment": "preview"}),
        ]:
            with self.subTest(key=key):
                guard, api = rehearsal_guard()
                guard.preflight()
                api.project[key] = value
                with self.assertRaises(RollbackError):
                    guard.rollback()
                self.assertEqual(api.posts, 0)

    def test_deployment_binding_drift_persists_across_preflights(self):
        for target in ("candidate", "prior"):
            with self.subTest(target=target):
                guard, api = rehearsal_guard()
                guard.preflight()
                getattr(api, target)["env_vars"]["ADDED"] = {"type": "plain_text"}
                self.assert_code("deployment_drift", guard.preflight)
                self.assert_code("rollback_closed", guard.rollback)
                self.assertEqual(api.posts, 0)
        guard, api = rehearsal_guard()
        guard.preflight()
        api.candidate["d1_databases"]["AVAILABILITY_D1"]["id"] = _uuid("8")
        self.assert_code("binding_drift", guard.rollback)
        self.assertEqual(api.posts, 0)

    def test_rejects_missing_secrets_and_malformed_binding_types(self):
        for kind in ("plain_text", "unknown", None):
            guard, api = rehearsal_guard()
            api.prior["env_vars"]["MAKE_CALLBACK_PROOF_KEY"]["type"] = kind
            self.assert_code("invalid_env_bindings", guard.preflight)
            self.assertEqual(api.posts, 0)
        guard, api = rehearsal_guard()
        api.prior["d1_databases"]["OUTCOME_MEASUREMENT_D1"]["id"] = ""
        self.assert_code("invalid_d1_bindings", guard.preflight)

    def test_canonical_full_metadata_is_checked(self):
        guard, api = rehearsal_guard()
        api.project["canonical_deployment"] = deepcopy(api.candidate)
        guard.preflight()
        api.project["canonical_deployment"]["env_vars"].pop("TURNSTILE_SECRET_KEY")
        self.assert_code("binding_drift", guard.rollback)
        self.assertEqual(api.posts, 0)

    def test_timeout_with_effect_is_reconciled_with_gets_only(self):
        for transient in (True, False):
            with self.subTest(transient=transient):
                guard, api = rehearsal_guard()

                def lose_ack():
                    api.restore()
                    raise TimeoutError("untrusted transport data")

                api.on_post = lose_ack
                guard.preflight()
                if transient:
                    api.get_faults[6] = ConnectionResetError()
                    self.assert_code("pages_request_failed", guard.preflight)
                result = guard.rollback()
                self.assertTrue(result["restored"])
                self.assertFalse(result["acknowledged"])
                self.assert_code("rollback_closed", guard.rollback)
                self.assertEqual(api.posts, 1)
                self.assertEqual([method for method, _ in api.calls[-4:]], ["POST", "GET", "GET", "GET"])

    def test_success_ack_does_not_prove_restoration_and_rejection_does_not_retry(self):
        for response in [None, {"success": False}, {"success": True, "result": {"id": _uuid("2")}}]:
            guard, api = rehearsal_guard()
            api.on_post = lambda: response
            guard.preflight()
            self.assert_code("rollback_unverified", guard.rollback)
            self.assertEqual(api.sleeps, [2] * 5)
            self.assert_code("rollback_closed", guard.rollback)
            self.assertEqual(api.posts, 1)

    def test_delayed_restore(self):
        env = _environ()
        api = _Pages(env)
        api.on_post = lambda: {"success": True, "result": {"id": _uuid("2")}}
        guard = PagesRollback.from_env(env, request=api, sleep=lambda _: api.restore())
        guard.preflight()
        self.assertEqual(guard.rollback()["readbacks"], 2)
        self.assertEqual(api.posts, 1)

    def test_post_restore_drift_is_terminal(self):
        for field in ("env", "d1", "stage", "sha", "canonical"):
            guard, api = rehearsal_guard()

            def drift():
                response = api.restore()
                if field == "env":
                    api.prior["env_vars"]["ADDED"] = {"type": "secret_text"}
                elif field == "d1":
                    api.prior["d1_databases"]["AVAILABILITY_D1"]["id"] = _uuid("8")
                elif field == "stage":
                    api.prior["latest_stage"]["status"] = "failure"
                elif field == "sha":
                    api.prior["deployment_trigger"]["metadata"]["commit_hash"] = "f" * 40
                else:
                    api.project["canonical_deployment"]["id"] = _uuid("9")
                return response

            api.on_post = drift
            guard.preflight()
            with self.subTest(field=field), self.assertRaises(RollbackError):
                guard.rollback()
            self.assertEqual(api.posts, 1)
            self.assertEqual(api.sleeps, [])

    def test_transport_failure_and_provider_payload_do_not_leak(self):
        def throw(*args):
            raise OSError("untrusted transport data")

        guard = PagesRollback.from_env(_environ(), request=throw)
        self.assert_code("pages_request_failed", guard.preflight)
        guard = PagesRollback.from_env(_environ(), request=lambda *args: {
            "success": True, "errors": ["untrusted provider data"], "result": {},
        })
        self.assert_code("pages_request_rejected", guard.preflight)

    @patch("pages_rollback.http.client.HTTPSConnection")
    def test_https_adapter_confines_authorization_and_refuses_redirects(self, https):
        response = https.return_value.getresponse.return_value
        response.status = 302
        guard = PagesRollback.from_env(_environ())
        self.assert_code("pages_request_rejected", guard.preflight)
        https.assert_called_once_with("api.cloudflare.com", timeout=5)
        self.assertEqual(https.return_value.request.call_count, 1)
        request = https.return_value.request.call_args
        self.assertEqual(request.args, ("GET", "/client/v4" + _Pages(_environ()).path
                                        + "/deployments/" + _uuid("2")))
        self.assertTrue(request.kwargs["headers"]["Authorization"].startswith("Bearer "))
        response.read.assert_not_called()
        https.return_value.close.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
