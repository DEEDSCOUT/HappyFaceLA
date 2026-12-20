"""Release-only browser watch. No production requests without explicit arming.
Run in a trusted release checkout, never from a remote PR with CI credentials.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
LIVE = "https://happyfacesla.com"
BEACON = "static.cloudflareinsights.com"
PROFILES = {"desktop": (1440, 900, 1), "mobile": (390, 844, 2)}
OBSERVE = "content-security-policy-report-only"
ENFORCE = "content-security-policy"
GUARDS = (ENFORCE, "x-frame-options", "x-content-type-options", "permissions-policy",
          "strict-transport-security", "referrer-policy", "cache-control")
GATEWAY = set(re.findall(r"sha256-[a-zA-Z0-9+/]{43}=", (ROOT/"scripts/build-headers.mjs").read_text()))
INIT = """
window.auditEvents=[];
addEventListener('securitypolicyviolation', e=>window.auditEvents.push(e.disposition));
document.addEventListener('submit', e=>{ e.preventDefault(); e.stopImmediatePropagation() },true);
"""


class Stop(Exception):
    """Constant diagnostic labels only."""


def require(ok, reason):
    if not ok:
        raise Stop(reason)


def contract(dist=ROOT/"dist"):
    routes = set()
    for path in dist.rglob("*.html"):
        rel = path.relative_to(dist).as_posix()
        require(rel == "404.html" or rel.endswith("index.html"), "route_shape")
        routes.add("/404" if rel == "404.html" else "/" + rel[:-10])
    require(len(routes) == 33 and {"/", "/contact/", "/reviews/", "/plan-my-party/"} <= routes,
            "route_count")
    headers = {}
    for line in (dist/"_headers").read_text().splitlines():
        if line.startswith("/_astro/"):
            break
        if line.startswith("  ") and ": " in line:
            name, value = line.strip().split(": ", 1)
            headers[name.lower()] = value
    require(all(headers.get(k) for k in GUARDS), "build_headers")
    policy = headers.get(OBSERVE, headers[ENFORCE])
    require(len(GATEWAY) == 2 and all(pin in policy for pin in GATEWAY), "pins")
    require("https://" + BEACON in policy and "https://cloudflareinsights.com" in policy, "beacon")
    return routes, headers


def matches(headers, expected, sha):
    return (all(headers.get(k) == expected.get(k) for k in (*GUARDS, OBSERVE))
            and headers.get("x-hfla-revision") == sha)


def check_sample(row):
    require(row["status"] == 200 and row["headers"], "edge_headers")
    require(not row["violations"], "csp")
    require(not row["errors"], "browser_error")
    require(row["executed"] == GATEWAY, "gateway_execution")
    require(row["beacon_script"] and row["beacon_attempt"], "beacon_execution")
    require(row["forms_safe"], "form_safety")


def check_sweep(samples, routes):
    require(len(routes) == 33 and len(samples) == 66 and
            set(samples) == {(profile, path) for path in routes for profile in PROFILES},
            "coverage")
    for row in samples.values():
        check_sample(row)


async def watch(guard, sweep, verify_restored, routes, *, clock=time.monotonic, sleep=asyncio.sleep):
    """Start observing only after the caller has matched the serving candidate."""
    guard.preflight()
    start = clock()
    count = 0
    try:
        while True:
            # Last sweep must START after five full minutes.
            final = clock() - start >= 300
            samples = await asyncio.wait_for(sweep(), timeout=210)
            check_sweep(samples, routes)
            count += 1
            guard.preflight()
            if final:
                return {"passed": True, "sweeps": count, "seconds": int(clock()-start)}
            await sleep(max(0, min(15, 300-(clock()-start))))
    except (Exception, asyncio.CancelledError) as failure:
        # rollback() rechecks current project and both immutable targets before POST.
        # An unrelated deployment must never be reverted on a stale observation.
        reason = str(failure) if isinstance(failure, Stop) else "watch_incomplete"
        try:
            result = guard.rollback()
            require(result["restored"] and result["bindings_match"], "restore_metadata")
            require(await verify_restored(), "restore_http")
        except Exception:
            raise Stop("recovery_unconfirmed") from None
        return {"passed": False, "reason": reason, "restored": True, "sweeps": count}


async def executed_pins(session, url):
    """Count executed inline code by digest, never tag text or mere DOM presence."""
    result = await session.send("Profiler.takePreciseCoverage")
    found = set()
    for script in result["result"]:
        if script["url"] != url or not any(r["count"] > 0 for fn in script["functions"]
                                           for r in fn["ranges"] if r["startOffset"] == 0):
            continue
        source = (await session.send("Debugger.getScriptSource",
                                     {"scriptId":script["scriptId"]}))["scriptSource"]
        digest = "sha256-" + base64.b64encode(hashlib.sha256(source.encode()).digest()).decode()
        if digest in GATEWAY:
            found.add(digest)
    return found


async def sample(browser, profile, path, expected, sha):
    width, height, scale = PROFILES[profile]
    ctx = await browser.new_context(viewport={"width":width,"height":height},
        device_scale_factor=scale, is_mobile=profile=="mobile", has_touch=profile=="mobile",
        service_workers="block", accept_downloads=False)
    row = dict(errors=0, beacon_script=False, beacon_attempt=False)
    url = LIVE + path
    async def isolate(route):
        req = route.request
        u = urlsplit(req.url)
        same = u.scheme == "https" and u.netloc == "happyfacesla.com"
        script = req.method == "GET" and req.resource_type == "script"
        allowed_script = u.scheme == "https" and u.netloc in (
            BEACON,"www.googletagmanager.com","www.clarity.ms","scripts.clarity.ms")
        rum = (same and u.path.startswith("/cdn-cgi/rum")) or (
            u.scheme == "https" and u.netloc == "cloudflareinsights.com" and u.path.startswith("/cdn-cgi/rum"))
        if rum and req.method == "POST":
            row["beacon_attempt"] = True
        # Do not relay diagnostics or telemetry. No production API submissions.
        if not rum and req.method=="GET" and (
                (same and (req.url == url or (req.resource_type in ("image","font","stylesheet","script")
                  and not u.path.startswith("/api/")) or u.path == "/api/google-reviews"))
                or (script and allowed_script)):
            res = await route.fetch(max_redirects=0, timeout=12000)
            if 300 <= res.status < 400:
                row["errors"] += 1
                return await route.abort()
            if u.netloc == BEACON and u.path.startswith("/beacon.min.js") and res.status == 200:
                row["beacon_script"] = True
            return await route.fulfill(response=res)
        if req.is_navigation_request() or script:
            row["errors"] += 1
            return await route.abort()
        return await route.fulfill(status=204,headers={
            "Access-Control-Allow-Origin":LIVE, "Access-Control-Allow-Credentials":"true",
            "Access-Control-Allow-Methods":"GET,POST,OPTIONS",
            "Access-Control-Allow-Headers":req.headers.get("access-control-request-headers","content-type")})
    def error(_):
        row["errors"] += 1
    try:
        await ctx.route_web_socket("**/*",lambda sock:sock.close())
        await ctx.route("**/*", isolate)
        page = await ctx.new_page()
        page.on("console", lambda msg: error(msg) if msg.type == "error" else None)
        page.on("pageerror", error)
        await page.add_init_script(INIT)
        session = await ctx.new_cdp_session(page)
        for command in ("Debugger.enable","Profiler.enable","Profiler.startPreciseCoverage"):
            await session.send(command, {"callCount": True,"detailed":True} if command.endswith("Coverage") else {})
        response = await page.goto(url, wait_until="load", timeout=25000)
        row.update(status=response.status, headers=matches(response.headers,expected,sha))
        await page.wait_for_timeout(2200)
        row["executed"] = await executed_pins(session,url)
        row["forms_safe"] = await page.evaluate("""()=>[...document.forms].every(f=>
              f.method==='post' && f.hasAttribute('action') && new URL(f.action).origin===location.origin)""")
        row["violations"] = await page.evaluate("window.auditEvents.length")
        # Leaving the page flushes visibility-based RUM. The route trap discards it.
        await page.goto("about:blank")
        await page.wait_for_timeout(350)
        check_sample(row)
        return row
    finally:
        await ctx.close()


async def sweep(browser, routes, headers, sha):
    semaphore = asyncio.Semaphore(5)
    samples = {}
    async def one(profile, path):
        async with semaphore:
            samples[(profile,path)] = await sample(browser,profile,path,headers,sha)
    tasks = [asyncio.create_task(one(p,path)) for path in sorted(routes) for p in PROFILES]
    try:
        await asyncio.gather(*tasks)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    return samples


async def baseline_http(api):
    for _ in range(6):
        try:
            home = await api.get(LIVE+"/",max_redirects=0,timeout=8000)
            contact = await api.get(LIVE+"/contact/",max_redirects=0,timeout=8000)
            checkout = await api.get(LIVE+"/api/create-checkout-session",max_redirects=0,timeout=8000)
            if (home.status == contact.status == 200 and checkout.status == 503 and
                all("x-hfla-revision" not in r.headers and OBSERVE not in r.headers for r in (home,contact))
                and re.search(r'<form\b(?=[^>]*method="post")(?=[^>]*action="/api/lead")',
                              await contact.text(),re.I)):
                return True
        except Exception:
            pass
        await asyncio.sleep(3)
    return False


async def run_live(stage):
    from pages_rollback import PagesRollback
    from playwright.async_api import async_playwright
    guard = PagesRollback.from_env()
    sha = guard.candidate_sha
    routes, expected = contract()
    require((OBSERVE in expected) == (stage=="report-only"), "stage")
    require(subprocess.check_output(["git","rev-parse","HEAD"], cwd=ROOT, text=True).strip() == sha
            and expected.get("x-hfla-revision") == sha, "revision")
    guard.preflight()
    async with async_playwright() as pw:
        # Do not pass deployment credentials to a browser subprocess.
        browser = await pw.chromium.launch(channel="msedge", env={k:v for k,v in os.environ.items()
            if k.upper() in {"PATH","SYSTEMROOT","TEMP","TMP","USERPROFILE","LOCALAPPDATA","APPDATA","HOME"}})
        api = await pw.request.new_context()
        try:
            async def collect():
                checkout = await api.get(LIVE+"/api/create-checkout-session",max_redirects=0,timeout=10000)
                require(checkout.status==503,"checkout")
                return await sweep(browser,routes,expected,sha)
            return await watch(guard,collect,lambda:baseline_http(api),routes)
        finally:
            await api.dispose()
            await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--watch-production",required=True,choices=("report-only","enforce"))
    args = parser.parse_args()
    try:
        outcome = asyncio.run(run_live(args.watch_production))
        print(json.dumps(outcome))
        raise SystemExit(0 if outcome["passed"] else 1)
    except Exception as exc:
        print(json.dumps({"passed":False,"stop":str(exc) if isinstance(exc,Stop) else "check_required"}))
        raise SystemExit(2)
