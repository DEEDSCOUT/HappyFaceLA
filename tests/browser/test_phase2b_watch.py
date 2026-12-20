"""Offline failure drills for the rollout runner. No external account or network."""
import asyncio
import base64
from hashlib import sha256
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from test_pages_rollback import rehearsal_guard
import phase2b_watch as watch

ROUTES = {f"/synthetic-{n}/" for n in range(33)}


def clean():
    return {(profile,path):dict(status=200, headers=True, executed=set(watch.GATEWAY),
            beacon_script=True, beacon_attempt=True, forms_safe=True, errors=0, violations=0)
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
                      {"beacon_script":False},{"beacon_attempt":False},{"forms_safe":False},
                      "missing_route","deadline"):
            with self.subTest(fault=fault):
                outcome, api = await rehearse(fault)
                self.assertFalse(outcome["passed"])
                self.assertTrue(api.restored and outcome["restored"])
                self.assertEqual(api.posts,1)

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
