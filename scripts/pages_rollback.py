"""One-shot Pages recovery for a separately authorized production observation.

There is no CLI or deployment operation. The caller owns the release window,
browser trigger, and independent checks of the restored public site. A successful
readback covers the deployed binding inventory, not redacted values or future
build settings. This controller cannot edit settings or promote a Preview.
"""

import http.client
import json
import os
import re
import ssl
import time
from dataclasses import dataclass
from threading import Lock


PROJECT = "happyfacesla"
BASE_SHA = "9a7f811b1d1f8222665fbd9295ab9131e7958f17"
ARM = "happyfacesla:production:instant-rollback"
_UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
_HEX_ID = re.compile(r"[a-f0-9]{32}")
_READBACKS = 6


class RollbackError(RuntimeError):
    """Only fixed codes may leave the controller."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


class _TransportError(RollbackError):
    """A network read failed before providing a usable response."""


def _require(condition, code):
    if not condition:
        raise RollbackError(code)


def _setting(environ, name):
    value = environ.get(name)
    return value if isinstance(value, str) else ""


def _transport(token, *, allow_post=False):
    # A fresh direct TLS connection per call. No redirects, proxies, or retries.
    def request(method, path):
        _require(method == "GET" or (allow_post and method == "POST"), "invalid_pages_method")
        connection = http.client.HTTPSConnection("api.cloudflare.com", timeout=5)
        try:
            connection.set_debuglevel(0)
            connection.request(method, "/client/v4" + path, headers={
                "Accept": "application/json",
                "Cache-Control": "no-cache",
                "Authorization": "Bearer " + token,
            })
            response = connection.getresponse()
            if not 200 <= response.status < 300:
                return {"success": False}
            return json.loads(response.read(2_000_000))
        finally:
            connection.close()

    return request


@dataclass(frozen=True, repr=False)
class _Pin:
    id: str
    sha: str

    def __post_init__(self):
        _require(_UUID.fullmatch(self.id) and re.fullmatch(r"[a-f0-9]{40}", self.sha),
                 "invalid_deployment_pin")


def _variables(env):
    _require(isinstance(env, dict) and env, "invalid_env_bindings")
    types = {}
    for name, entry in env.items():
        _require(isinstance(name, str) and name and isinstance(entry, dict)
                 and entry.get("type") in ("secret_text", "plain_text"), "invalid_env_bindings")
        types[name] = entry["type"]
    for name in ("MAKE_CALLBACK_API_KEY", "MAKE_CALLBACK_PROOF_KEY", "MAKE_WEBHOOK_API_KEY"):
        _require(types.get(name) == "secret_text", "invalid_env_bindings")
    return tuple(sorted(types.items()))


def _databases(d1):
    _require(isinstance(d1, dict) and set(d1) == {"AVAILABILITY_D1", "OUTCOME_MEASUREMENT_D1"},
             "invalid_d1_bindings")
    for entry in d1.values():
        _require(isinstance(entry, dict) and isinstance(entry.get("id"), str)
                 and _UUID.fullmatch(entry["id"]), "invalid_d1_bindings")
    return tuple(sorted((name, entry["id"]) for name, entry in d1.items()))


def _check_identity(record, pin, project_id, *, compact=False):
    """The canonical pointer can be compact. Check every identity field it includes."""
    expected = {
        "id": pin.id, "environment": "production", "production_branch": "main",
        "project_name": PROJECT, "project_id": project_id,
        "uses_functions": True, "is_skipped": False,
    }
    for key, value in expected.items():
        if compact and key not in record and key != "id":
            continue
        actual = record.get(key)
        _require(type(actual) is type(value) and actual == value, "deployment_mismatch")
    if not compact or "latest_stage" in record:
        stage = record.get("latest_stage")
        _require(isinstance(stage, dict) and stage.get("name") == "deploy"
                 and stage.get("status") == "success", "deployment_not_successful")
    if not compact or "deployment_trigger" in record:
        trigger = record.get("deployment_trigger")
        metadata = trigger.get("metadata") if isinstance(trigger, dict) else None
        _require(isinstance(metadata, dict) and metadata.get("branch") == "main"
                 and metadata.get("commit_hash") == pin.sha, "deployment_source_mismatch")


@dataclass(frozen=True, repr=False)
class _Snapshot:
    project_id: str
    variables: tuple
    databases: tuple


class _PagesReader:
    """Read the pinned production artifact and project without arming recovery."""

    _allow_post = False

    def __init__(self, environ, *, request=None):
        self._account = _setting(environ, "CLOUDFLARE_ACCOUNT_ID")
        token = _setting(environ, "CLOUDFLARE_API_TOKEN")
        _require(_HEX_ID.fullmatch(self._account) and re.fullmatch(r"[!-~]{16,1024}", token),
                 "invalid_pages_credentials")
        self._prior = _Pin(_setting(environ, "HFLA_ROLLBACK_DEPLOYMENT_ID"),
                           _setting(environ, "HFLA_ROLLBACK_SHA"))
        _require(self.rollback_sha == BASE_SHA, "invalid_rollback_target")
        self._path = f"/accounts/{self._account}/pages/projects/{PROJECT}"
        self._request = _transport(token, allow_post=self._allow_post) if request is None else request

    @property
    def rollback_id(self):
        return self._prior.id

    @property
    def rollback_sha(self):
        return self._prior.sha

    def _call(self, method, suffix=""):
        try:
            response = self._request(method, self._path + suffix)
        except (ssl.SSLError, PermissionError):
            # A trust or permission failure must never authorize a recovery recheck.
            raise RollbackError("pages_request_failed") from None
        except (OSError, http.client.IncompleteRead):
            raise _TransportError("pages_request_failed") from None
        except Exception:
            # Providers and transports can include credentials and raw bodies in errors.
            raise RollbackError("pages_request_failed") from None
        _require(isinstance(response, dict) and response.get("success") is True
                 and response.get("errors", []) == [], "pages_request_rejected")
        result = response.get("result")
        _require(isinstance(result, dict), "invalid_pages_response")
        _require(result.get("account_id", self._account) == self._account, "account_mismatch")
        return result

    def _deployment(self, pin):
        record = self._call("GET", f"/deployments/{pin.id}")
        project_id = record.get("project_id")
        _require(isinstance(project_id, str) and (_UUID.fullmatch(project_id)
                 or _HEX_ID.fullmatch(project_id)), "invalid_project_id")
        _check_identity(record, pin, project_id)
        return _Snapshot(project_id, _variables(record.get("env_vars")),
                         _databases(record.get("d1_databases")))

    def _active(self, snapshots, *, verify_settings=False):
        project = self._call("GET")
        _require(project.get("name") == PROJECT and project.get("production_branch") == "main"
                 and project.get("id") == snapshots[self._prior].project_id, "project_mismatch")
        active = project.get("canonical_deployment")
        _require(isinstance(active, dict), "missing_canonical_deployment")
        pin = next((item for item in snapshots if item.id == active.get("id")), None)
        _require(pin is not None, "active_deployment_drift")
        saved = snapshots[pin]
        _check_identity(active, pin, saved.project_id, compact=True)
        if "env_vars" in active:
            _require(_variables(active["env_vars"]) == saved.variables, "binding_drift")
        if "d1_databases" in active:
            _require(_databases(active["d1_databases"]) == saved.databases, "binding_drift")
        if verify_settings:
            configs = project.get("deployment_configs")
            production = configs.get("production") if isinstance(configs, dict) else None
            _require(isinstance(production, dict), "missing_production_config")
            _require(_variables(production.get("env_vars")) == saved.variables
                     and _databases(production.get("d1_databases")) == saved.databases, "binding_drift")
        return pin


class PagesRollback(_PagesReader):
    """Requires explicit pins, authenticated preflight and a second check before POST."""

    _allow_post = True

    @classmethod
    def certify_prior(cls, environ):
        """Verify the active baseline and binding inventory using a GET-only client."""
        reader = _PagesReader(environ)
        prior = reader._deployment(reader._prior)
        reader._active({reader._prior: prior}, verify_settings=True)
        return {"rollback_target_verified": True, "active_prior_verified": True, "bindings_match": True}

    @classmethod
    def from_env(cls, environ=None, *, request=None, sleep=time.sleep):
        return cls(os.environ if environ is None else environ, request=request, sleep=sleep)

    def __init__(self, environ, *, request, sleep):
        _require(_setting(environ, "HFLA_PAGES_ROLLBACK_ARM") == ARM, "rollback_not_armed")
        super().__init__(environ, request=request)
        self._candidate = _Pin(_setting(environ, "HFLA_CANDIDATE_DEPLOYMENT_ID"),
                               _setting(environ, "HFLA_CANDIDATE_SHA"))
        _require(self.candidate_sha != self.rollback_sha and self.candidate_id != self.rollback_id,
                 "invalid_rollback_target")
        self._sleep = sleep
        self._lock = Lock()
        self._verified = None
        self._state = "ready"

    @property
    def candidate_id(self):
        return self._candidate.id

    @property
    def candidate_sha(self):
        return self._candidate.sha

    def _verify(self):
        prior = self._deployment(self._prior)
        # Fail on known drift even if the next read would time out.
        _require(self._verified is None or prior == self._verified[self._prior], "deployment_drift")
        candidate = self._deployment(self._candidate)
        _require(prior.project_id == candidate.project_id, "project_mismatch")
        _require(prior.databases == candidate.databases, "binding_drift")
        snapshots = {self._prior: prior, self._candidate: candidate}
        _require(self._verified is None or snapshots == self._verified, "deployment_drift")
        # Read the active pointer last to minimize the gap before the single POST.
        _require(self._active(snapshots) == self._candidate, "candidate_not_active")
        self._verified = snapshots

    def preflight(self):
        with self._lock:
            _require(self._state == "ready", "rollback_closed")
            self._state = "closed"
            try:
                self._verify()
            except _TransportError:
                # The watcher must stop. Only rollback may recheck a prior good snapshot.
                if self._verified is not None:
                    self._state = "recheck"
                raise
            self._state = "ready"
        return {"candidate_verified": True, "rollback_target_verified": True}

    def rollback(self):
        with self._lock:
            _require(self._state in ("ready", "recheck"), "rollback_closed")
            self._state = "closed"
            _require(self._verified is not None, "preflight_required")
            self._verify()
        try:
            result = self._call("POST", f"/deployments/{self.rollback_id}/rollback")
            acknowledged = result.get("id") == self.rollback_id
        except RollbackError:
            # Even a lost acknowledgement may mean that the change took effect.
            acknowledged = False

        for attempt in range(1, _READBACKS + 1):
            if attempt > 1:
                self._sleep(2)
            try:
                if self._active(self._verified) == self._candidate:
                    continue
                restored = self._deployment(self._prior)
                _require(restored == self._verified[self._prior], "restored_binding_drift")
                _require(self._active(self._verified) == self._prior, "active_deployment_drift")
            except RollbackError as error:
                if error.code == "pages_request_failed":
                    continue
                raise
            return {"restored": True, "acknowledged": acknowledged, "readbacks": attempt,
                    "bindings_match": True}
        raise RollbackError("rollback_unverified")
