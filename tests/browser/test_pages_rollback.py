"""Offline Pages fixtures for the controller tests and the browser rehearsal."""

import sys
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from pages_rollback import ARM, BASE_SHA, PagesRollback, RollbackError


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
        guard, api = rehearsal_guard()

        def lose_ack():
            api.restore()
            raise TimeoutError("untrusted transport data")

        api.on_post = lose_ack
        guard.preflight()
        result = guard.rollback()
        self.assertTrue(result["restored"])
        self.assertFalse(result["acknowledged"])
        self.assertEqual(api.posts, 1)
        self.assert_code("rollback_closed", guard.rollback)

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
