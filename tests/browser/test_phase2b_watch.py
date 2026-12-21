"""Offline failure drills for the rollout runner. No external account or network."""
import asyncio
import base64
from hashlib import sha256
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from test_pages_rollback import rehearsal_guard, RollbackError
import phase2b_watch as watch

ROUTES = {f"/synthetic-{n}/" for n in range(33)}


def clean():
    return {(profile,path):dict(status=200, headers=True, executed=set(watch.GATEWAY),
            beacon_script=True, beacon_executed=True, beacon_attempt=True,
            forms_safe=True, errors=0, violations=0)
            for profile in watch.PROFILES for path in ROUTES}


async def rehearse(fault=None, readback=True):
    guard, api = rehearsal_guard()
    elapsed = 0
    async def sleep(seconds):
        nonlocal elapsed
        elapsed += seconds
    async def sweep():
        matrix = clean()
        key = list(matrix)[-1]
        if fault == "missing_route":
            matrix.pop(key)
        elif fault == "deadline":
            raise asyncio.TimeoutError
        elif fault:
            matrix[key].update(fault)
        return matrix
    async def restored():
        return api.restored and readback
    outcome = await watch.watch(guard,sweep,restored,ROUTES,clock=lambda:elapsed,sleep=sleep)
    return outcome, api


class WatchDrill(unittest.IsolatedAsyncioTestCase):
    async def test_full_window_without_rollback(self):
        outcome, api = await rehearse()
        self.assertTrue(outcome["passed"])
        self.assertGreaterEqual(outcome["seconds"],300)
        self.assertGreaterEqual(outcome["sweeps"],2)
        self.assertEqual(api.posts,0)

    async def test_automatic_recovery(self):
        for fault in ({"violations":1},{"errors":1},{"status":503},{"headers":False},
                      {"executed":set()},{"executed":set(list(watch.GATEWAY)[:1])},
                      {"beacon_script":False},{"beacon_executed":False},{"beacon_attempt":False},
                      {"forms_safe":False},
                      "missing_route","deadline"):
            with self.subTest(fault=fault):
                outcome, api = await rehearse(fault)
                self.assertFalse(outcome["passed"])
                self.assertTrue(api.restored and outcome["restored"])
                self.assertEqual(api.posts,1)

    async def test_initial_timeout_cannot_arm_recovery(self):
        guard, api = rehearsal_guard()
        api.get_faults[1] = TimeoutError()
        sweep = AsyncMock()
        with self.assertRaisesRegex(RollbackError, "pages_request_failed"):
            await watch.watch(guard, sweep, AsyncMock(), ROUTES)
        sweep.assert_not_awaited()
        self.assertEqual(api.posts, 0)

    async def test_periodic_timeout_requires_fresh_recheck(self):
        for repeat in (False, True):
            with self.subTest(repeat=repeat):
                guard, api = rehearsal_guard()
                api.get_faults[4] = TimeoutError()
                if repeat:
                    api.get_faults[5] = TimeoutError()
                sweep = AsyncMock(return_value=clean())
                readback = AsyncMock(return_value=True)
                if repeat:
                    with self.assertRaisesRegex(watch.Stop, "recovery_unconfirmed"):
                        await watch.watch(guard, sweep, readback, ROUTES)
                    readback.assert_not_awaited()
                else:
                    outcome = await watch.watch(guard, sweep, readback, ROUTES)
                    self.assertFalse(outcome["passed"])
                    self.assertTrue(outcome["restored"] and api.restored)
                    self.assertEqual(api.calls[4:7], api.calls[:3])
                    readback.assert_awaited_once()
                sweep.assert_awaited_once()
                self.assertEqual(api.posts, 0 if repeat else 1)

    async def test_runner_certifies_once_before_first_public_read(self):
        guard, api = rehearsal_guard()
        api.get_faults[4] = TimeoutError()
        readings = []
        async def checkout(*args, **kwargs):
            readings.append(len(api.calls))
            return SimpleNamespace(status=503)
        http = SimpleNamespace(get=checkout, dispose=AsyncMock())
        driver = MagicMock()
        driver.__aenter__.return_value = SimpleNamespace(
            chromium=SimpleNamespace(launch=AsyncMock(return_value=SimpleNamespace(close=AsyncMock()))),
            request=SimpleNamespace(new_context=AsyncMock(return_value=http)))
        headers = {watch.OBSERVE: "test", "x-hfla-revision": guard.candidate_sha}
        with (patch.dict(sys.modules, {"playwright.async_api": SimpleNamespace(async_playwright=lambda:driver)}),
              patch("pages_rollback.PagesRollback.from_env", return_value=guard),
              patch.object(watch, "contract", return_value=(ROUTES, headers)),
              patch.object(watch.subprocess, "check_output", return_value=guard.candidate_sha),
              patch.object(watch, "sweep", return_value=clean()),
              patch.object(watch, "baseline_http", return_value=True)):
            outcome = await watch.run_live("report-only")
        self.assertEqual(readings, [3])
        self.assertFalse(outcome["passed"])
        self.assertTrue(outcome["restored"])
        self.assertEqual(api.posts, 1)

    async def test_public_readback_required(self):
        with self.assertRaisesRegex(watch.Stop,"recovery_unconfirmed"):
            await rehearse({"violations":1},False)

    def test_headers_and_revision(self):
        values = {k:"yes" for k in watch.GUARDS}
        values[watch.OBSERVE] = "staged"
        delivered = dict(values)
        delivered["x-hfla-revision"] = "a"*40
        self.assertTrue(watch.matches(delivered, values,"a"*40))
        self.assertFalse(watch.matches(delivered, values,"b"*40))
        delivered.pop(watch.OBSERVE)
        self.assertFalse(watch.matches(delivered, values,"a"*40))


class IsolatedScripts(unittest.IsolatedAsyncioTestCase):
    start = "https://www.clarity.ms/tag/sample"
    asset = "https://scripts.clarity.ms/1.2.3-beta/clarity.js"
    beacon = "https://static.cloudflareinsights.com/beacon.min.js/v123"
    good = (200, {"content-type": "application/javascript; charset=utf-8",
                  "set-cookie": "ignored"}, b"window.fixture = true")

    def route(self, url, method="GET"):
        request = SimpleNamespace(url=url, method=method, resource_type="script")
        return SimpleNamespace(request=request, fulfill=AsyncMock())

    async def test_gateway_redirect_reconstructs_only_id(self):
        public = watch.LIVE + "/z2lt/"
        provider = "https://www.googletagmanager.com/gtag/js"
        location = provider + "?fps=1&mpath=%2Fz2lt%2F&gtm_region_override=1&gdev=1&id=G-TEST&ekey=omit"
        get = Mock(side_effect=[(302, {"location": location}, b""), self.good])
        self.assertEqual(await watch.serve_script(self.route(public), get=get), ("gateway", 1))
        self.assertEqual([arg.args for arg in get.call_args_list], [(public,), (provider + "?id=G-TEST",)])
        for bad in (provider + "?id=bad", provider + "?id=G-TEST&id=G-TEST",
                    location.replace(".com/", ".com.invalid/"), location.replace("/js?", "/other?")):
            get = Mock(return_value=(302, {"location": bad}, b""))
            with self.assertRaises(watch.Stop):
                await watch.serve_script(self.route(public), get=get)
            get.assert_called_once_with(public)

    async def test_same_path_gateway_redirect_before_static_script(self):
        public = watch.LIVE + "/z2lt/"
        dest = "https://www.googletagmanager.com/gtag/js?id=G-TEST"
        hop = "/z2lt/?fps=1"
        get = Mock(side_effect=[(302, {"location":hop}, b""),
                                (302, {"location":dest + "&fps=1"}, b""), self.good])
        self.assertEqual(await watch.serve_script(self.route(public), get=get), ("gateway", 2))
        self.assertEqual([arg.args for arg in get.call_args_list],
                         [(public,), (watch.LIVE + hop,), (dest,)])
        for bad in (hop+"&extra=1",hop+"234",hop+"#a",hop.replace("fps","other"),"//invalid.test"+hop):
            get = Mock(return_value=(302, {"location":bad}, b""))
            with self.assertRaises(watch.Stop):
                await watch.serve_script(self.route(public), get=get)
            get.assert_called_once_with(public)
        get = Mock()
        with self.assertRaises(watch.Stop):
            await watch.serve_script(self.route(public + "?fps=1"), get=get)
        get.assert_not_called()

    async def test_unknown_opaque_resource_never_sent(self):
        get = Mock()
        with self.assertRaises(watch.Stop):
            await watch.serve_script(self.route(watch.LIVE + "/z2lt/" + "a"*48), get=get)
        get.assert_not_called()

    async def test_permitted_redirect_uses_only_static_get(self):
        route = self.route(self.start + "?ignored=example")
        get = Mock(side_effect=[(302, {"location": self.asset}, b""), self.good])
        self.assertEqual(await watch.serve_script(route, get=get), ("clarity", 1))
        self.assertEqual([args.args for args in get.call_args_list], [(self.start,), (self.asset,)])
        route.fulfill.assert_awaited_once_with(status=200, content_type="application/javascript",
                                              headers={}, body=self.good[2])

    async def test_permitted_redirect_does_not_hide_browser_errors(self):
        for event in ("console", "pageerror", "csp"):
            with self.subTest(event=event):
                ctx, page = AsyncMock(), AsyncMock()
                listeners = {}
                page.on = lambda name, callback: listeners.update({name:callback})
                ctx.new_page.return_value = page
                page.evaluate.side_effect = [True, int(event == "csp")]
                async def navigate(url, **kwargs):
                    if url == "about:blank":
                        if event != "csp":
                            listeners[event](SimpleNamespace(type="error"))
                        return
                    handle = ctx.route.call_args.args[1]
                    await handle(self.route(self.start))
                    return SimpleNamespace(status=200, headers={"x-hfla-revision":"test"})
                page.goto.side_effect = navigate
                browser = SimpleNamespace(new_context=AsyncMock(return_value=ctx))
                get = Mock(side_effect=[(302, {"location": self.asset}, b""), self.good])
                serve = watch.serve_script
                with (patch.object(watch, "serve_script", lambda route: serve(route, get=get)),
                      patch.object(watch, "execution_evidence", return_value=(watch.GATEWAY, True)),
                      self.assertRaisesRegex(watch.Stop, "csp" if event == "csp" else "browser_error")):
                    await watch.sample(browser, "desktop", "/404", {}, "test")
                self.assertEqual(get.call_count, 2)
                ctx.close.assert_awaited_once()

    async def test_transport_never_inherits_browser_state_or_follows_automatically(self):
        with patch.object(watch.http.client, "HTTPSConnection") as connection:
            response = connection.return_value.getresponse.return_value
            response.status = 302
            response.headers = {"location": self.asset}
            self.assertEqual(watch._script_get(self.start), (302, response.headers, b""))
            connection.assert_called_once_with("www.clarity.ms", timeout=12)
            connection.return_value.request.assert_called_once_with(
                "GET", "/tag/sample", headers={"Accept-Encoding": "identity"})
            response.read.assert_not_called()
            connection.return_value.close.assert_called_once()

    async def test_reject_redirect_before_unapproved_get(self):
        for location in ("", self.start, self.asset + "?ignored=x", self.asset + "#x",
                         self.asset.replace("https:", "http:"), self.asset.replace("://", "://user@"),
                         self.asset.replace(".ms/", ".ms:9443/"), self.asset.replace(".ms/", ".ms.invalid/"),
                         self.asset.replace("clarity.js", "%2fother.js"), "/other", self.beacon,
                         "https://googleads.g.doubleclick.net/pagead/viewthroughconversion/123/"):
            with self.subTest(location=location):
                route = self.route(self.start)
                get = Mock(return_value=(307, {"location": location}, b""))
                with self.assertRaises(watch.Stop):
                    await watch.serve_script(route, get=get)
                get.assert_called_once_with(self.start)
                route.fulfill.assert_not_awaited()

    async def test_redirect_limit_and_non_script_responses(self):
        for chain in ([(301, {"location": self.asset.replace("1.2.3", f"1.2.{n}")}, b"")
                       for n in range(3)], [(304, {}, b"")], [(404, {}, b"")],
                      [(200, {"content-type":"text/html"}, b"invalid")]):
            route = self.route(self.start)
            get = Mock(side_effect=chain)
            with self.assertRaises(watch.Stop):
                await watch.serve_script(route, get=get)
            self.assertEqual(get.call_count, len(chain))
            route.fulfill.assert_not_awaited()

    async def test_telemetry_and_widget_are_local_and_paths_are_exact(self):
        get = Mock()
        for url, kind in (
            ("https://googleads.g.doubleclick.net/pagead/viewthroughconversion/123/?test=1", "viewthrough"),
            ("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit", "turnstile"),
        ):
            route = self.route(url)
            self.assertEqual(await watch.serve_script(route, get=get), (kind, 0))
            route.fulfill.assert_awaited_once()
        for url in ("https://googleads.g.doubleclick.net/pagead/other/",
                    "https://ad.doubleclick.net/ccm/sample", watch.LIVE+"/api/lead", self.beacon + ".evil"):
            with self.assertRaises(watch.Stop):
                await watch.serve_script(self.route(url), get=get)
        with self.assertRaises(watch.Stop):
            await watch.serve_script(self.route(self.beacon, "POST"), get=get)
        get.assert_not_called()
        self.assertTrue(watch.is_rum(watch.LIVE + "/cdn-cgi/rum"))
        self.assertTrue(watch.is_rum("https://cloudflareinsights.com/cdn-cgi/rum/?sample"))
        self.assertFalse(watch.is_rum(watch.LIVE + "/cdn-cgi/rum-wrong"))
        self.assertFalse(watch.is_rum("http://cloudflareinsights.com/cdn-cgi/rum"))

    async def test_gateway_query_is_rebuilt_without_measurement_data(self):
        for target in (watch.LIVE+"/z2lt/", watch.LIVE+"/_astro/app.test.js",
                       watch.LIVE+"/z2lt/?id=AW-123",
                       "https://www.googletagmanager.com/gtag/js?id=G-TEST"):
            get = Mock(return_value=self.good)
            route = self.route(target + ("&cx=1&gtm=fixture&f=ignored" if "?" in target else ""))
            await watch.serve_script(route, get=get)
            get.assert_called_once_with(target)

    async def test_one_snapshot_counts_only_executed_gateway_and_beacon(self):
        def entry(url, count=1):
            return {"url":url, "scriptId":"1",
                    "functions":[{"ranges":[{"count":count, "startOffset":0}]}]}
        code = "window.fixture=true"
        pin = "sha256-" + base64.b64encode(sha256(code.encode()).digest()).decode()
        for count in (0, 1):
            session = SimpleNamespace(send=AsyncMock(side_effect=[
                {"result":[entry(watch.LIVE), entry(self.beacon, count), entry(self.beacon + ".other")]},
                {"scriptSource":code}]))
            with patch.object(watch, "GATEWAY", {pin}):
                self.assertEqual(await watch.execution_evidence(session, watch.LIVE), ({pin}, bool(count)))
            self.assertEqual(session.send.await_count, 2)


@unittest.skipUnless(os.getenv("HFLA_OFFLINE_CSP_DRILL")=="1","requires compiled dist and Playwright")
class BrowserDrill(unittest.IsolatedAsyncioTestCase):
    async def test_real_browser_policy_sensors_and_one_recovery(self):
        from playwright.async_api import async_playwright
        routes, expected = watch.contract()
        self.assertEqual(len(routes),33)
        self.assertIn(watch.OBSERVE,expected)
        candidate = expected[watch.OBSERVE]
        control="window.inlineProbe=true;"
        pin="sha256-"+base64.b64encode(sha256(control.encode()).digest()).decode()
        url="https://csp-fixture.invalid/"
        async with async_playwright() as pw:
            browser=await pw.chromium.launch(channel="msedge" if sys.platform=="win32" else None,
                args=["--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND"])
            try:
                for mode in ("report","enforce","control"):
                    with self.subTest(mode=mode):
                        ctx=await browser.new_context(offline=True,service_workers="block")
                        page=await ctx.new_page()
                        await page.add_init_script(watch.INIT)
                        session=await ctx.new_cdp_session(page)
                        await session.send("Debugger.enable")
                        await session.send("Profiler.enable")
                        await session.send("Profiler.startPreciseCoverage",{"callCount":True,"detailed":True})
                        async def intercept(route):
                            if route.request.url!=url:
                                return await route.abort()
                            h={watch.ENFORCE:expected[watch.ENFORCE],watch.OBSERVE:candidate}
                            if mode=="enforce":
                                h={watch.ENFORCE:candidate.split("; report-to")[0]}
                            if mode=="control":
                                h={watch.ENFORCE:"script-src '"+pin+"'"}
                            await route.fulfill(content_type="text/html",body="<script>"+control+"</script>",headers=h)
                        await ctx.route("**/*",intercept)
                        await page.goto(url)
                        await page.wait_for_timeout(350)
                        self.assertEqual(await page.evaluate("window.inlineProbe===true"),mode!="enforce")
                        events=await page.evaluate("window.auditEvents")
                        if mode=="control":
                            self.assertEqual(events,[])
                            with patch.object(watch,"GATEWAY",{pin}):
                                self.assertEqual(await watch.executed_pins(session,url),{pin})
                        else:
                            self.assertEqual(events,[mode])
                            result, api = await rehearse({"violations":len(events)})
                            self.assertTrue(api.restored and result["restored"])
                            self.assertEqual(api.posts,1)
                        await ctx.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    unittest.main()
