"""Demand a successful intercepted fetch AND a decoded gallery before navigation."""
from contextlib import redirect_stderr
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import Mock

spec = spec_from_file_location("consent", Path(__file__).with_name("verify-release-consent.py"))
gate = module_from_spec(spec)
spec.loader.exec_module(gate)
paths = [f"/images/gallery/face-painting/example-{n:02}.webp" for n in range(17)]


class Gallery(TestCase):
    def test_decode_cannot_override_requestfailure_incomplete_response_or_missing_image(self):
        for error in ("", "abort", "pending", "wrong-status", "missing", "decode", "duplicate"):
            with self.subTest(error=error), redirect_stderr(StringIO()) as failures:
                watcher = gate.ServiceAssets()
                for path in paths:
                    req = Mock(url=gate.offline.ORIGIN + path, resource_type="image")
                    watcher.start(req)
                    if path == paths[-1] and error == "abort":
                        watcher.failed(req)
                        continue
                    status = 404 if path == paths[-1] and error == "wrong-status" else 200
                    watcher.response(Mock(request=req, status=status))
                    if path != paths[-1] or error != "pending":
                        watcher.finish(req)
                urls = [gate.offline.ORIGIN + path for path in paths]
                expected = urls[:-1] if error == "missing" else urls
                decoded = urls[:-1] if error == "decode" else urls
                if error == "duplicate":
                    expected = urls[:-1] + urls[:1]
                if error:
                    with self.assertRaises(AssertionError):
                        watcher.verify(expected, decoded)
                    if error not in ("missing", "duplicate"):
                        self.assertIn(paths[-1], failures.getvalue())
                else:
                    watcher.verify(expected, decoded)
                    self.assertEqual(failures.getvalue(), "")

    def test_external_query_or_path_never_enters_diagnostics(self):
        watcher = gate.ServiceAssets()
        req = Mock(url="https://example.test/private-case?fixture=true", resource_type="script")
        with redirect_stderr(StringIO()) as failures:
            watcher.start(req)
            watcher.failed(req)
            with self.assertRaises(AssertionError):
                watcher.verify([], [])
        self.assertNotIn("private-case", failures.getvalue())
        self.assertNotIn("fixture", failures.getvalue())


if __name__ == "__main__":
    main()
