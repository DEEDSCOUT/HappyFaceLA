"""Release-only browser watch. No production requests without explicit arming.
Run in a trusted release checkout, never from a remote PR with CI credentials.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import time
from urllib.parse import parse_qs, urljoin, urlsplit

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
    require(row["beacon_script"] and row["beacon_executed"] and row["beacon_attempt"],
            "beacon_execution")
    require(row["forms_safe"], "form_safety")


def check_sweep(samples, routes):
    require(len(routes) == 33 and len(samples) == 66 and
            set(samples) == {(profile, path) for path in routes for profile in PROFILES},
            "coverage")
    for row in samples.values():
        check_sample(row)


async def watch(guard, sweep, verify_restored, routes, *, clock=time.monotonic, sleep=asyncio.sleep):
    """Start observing only after the caller has matched the serving candidate."""
    # The sole initial certification, before any public request. A failed initial
    # read cannot authorize recovery. All subsequent reads are inside the guard.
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


async def execution_evidence(session, url):
    """Coverage counters reset on read. Inspect both inline and external code at once."""
    result = await session.send("Profiler.takePreciseCoverage")
    found = set()
    beacon = False
    for script in result["result"]:
        if not any(r["count"] > 0 for fn in script["functions"]
                   for r in fn["ranges"] if r["startOffset"] == 0):
            continue
        if script["url"] != url:
            if is_beacon(script["url"]):
                beacon = True
            continue
        source = (await session.send("Debugger.getScriptSource",
                                     {"scriptId":script["scriptId"]}))["scriptSource"]
        digest = "sha256-" + base64.b64encode(hashlib.sha256(source.encode()).digest()).decode()
        if digest in GATEWAY:
            found.add(digest)
    return found, beacon


async def executed_pins(session, url):
    return (await execution_evidence(session, url))[0]


def is_beacon(url):
    return bool(re.fullmatch(r"https://static\.cloudflareinsights\.com/beacon\.min\.js(?:/[A-Za-z0-9_-]+)?", url))


def is_rum(url):
    u = urlsplit(url)
    return (u.scheme == "https" and u.netloc in ("happyfacesla.com", "cloudflareinsights.com")
            and u.path in ("/cdn-cgi/rum", "/cdn-cgi/rum/"))


# Public, query-free gateway JS paths verified by isolated GET. Never relay
# a new opaque path, cookie or query from the browser to a collector.
GATEWAY_ASSETS = frozenset((
    "312b826fcb72e8329dd76c1a5619c22ba5ca484e38333ee225475e0f23ce47f2",
    "3b6756ba1e1f68029b3498bf1d1cc05c06389503d43ba82851a386eaf4eff887",
    "5697c6454b8d1804972d1c2e2d72a26355d89f2e7de0a468ec5fbbe6a97ea952",
))


def _script_target(url):
    """Reconstruct the static request. Never relay a browser query or request headers."""
    try:
        u = urlsplit(url)
    except ValueError:
        raise Stop("script_url") from None
    require(u.scheme == "https" and not u.fragment and not re.search(r"[\s\\]", url), "script_url")
    host, path = u.netloc, u.path
    static = "https://" + host + path
    if is_beacon(url):
        return "beacon", static
    if host == "happyfacesla.com":
        if (not u.query and re.fullmatch(r"/z2lt/[a-zA-Z0-9_-]{48,51}", path)
                and hashlib.sha256(path[6:].encode()).hexdigest() in GATEWAY_ASSETS):
            return "gateway", static
        if path == "/z2lt/" and not u.query:
            return "gateway", static
        if re.fullmatch(r"/_astro/[\w.-]+\.m?js", path, re.ASCII):
            return "asset", static
    if ((host == "www.clarity.ms" and re.fullmatch(r"/tag/[a-z0-9]+", path)) or
            (host == "scripts.clarity.ms" and re.fullmatch(r"/\d+\.\d+\.\d+(?:-beta)?/clarity\.js", path))):
        return "clarity", static
    if ((host == "www.googletagmanager.com" and path in ("/gtag/js", "/gtag/destination", "/gtm.js"))
            or (host == "happyfacesla.com" and path in ("/z2lt/", "/z2lt/gtag/js", "/z2lt/gtag/destination"))):
        ids = parse_qs(u.query).get("id", [])
        require(len(ids) == 1 and re.fullmatch(r"(?:G|GT|GTM|AW|DC)-[A-Z0-9]{2,24}", ids[0]), "script_id")
        return "gateway", static + "?id=" + ids[0]
    if host == "googleads.g.doubleclick.net" and re.fullmatch(r"/pagead/viewthroughconversion/\d+/?", path):
        return "viewthrough", None
    if host == "challenges.cloudflare.com" and path == "/turnstile/v0/api.js":
        return "turnstile", None
    raise Stop("script_target")


def _script_get(url):
    """One direct GET with no ambient credentials, cookies, referrer or automatic redirects."""
    u = urlsplit(url)
    conn = http.client.HTTPSConnection(u.netloc, timeout=12)
    try:
        conn.request("GET", u.path + ("?" + u.query if u.query else ""),
                     headers={"Accept-Encoding": "identity"})
        res = conn.getresponse()
        return res.status, res.headers, res.read(4_194_305) if res.status == 200 else b""
    except (OSError, http.client.HTTPException):
        raise Stop("script_transport") from None
    finally:
        conn.close()


async def serve_script(route, *, get=_script_get):
    """Only reviewed script families may redirect. Fulfill the original request locally."""
    req = route.request
    require(req.method == "GET" and req.resource_type == "script", "script_method")
    kind, target = _script_target(req.url)
    if target is None:
        # No outbound measurement or interactive widget. These are isolation fixtures,
        # never evidence of provider execution or successful delivery.
        await route.fulfill(status=200, content_type="application/javascript", body="/* isolated */")
        return kind, 0
    visited = set()
    while True:
        require(target not in visited and len(visited) < 3, "script_redirect_limit")
        visited.add(target)
        status, headers, body = await asyncio.to_thread(get, target)
        if status == 200:
            break
        location = headers.get("location", "")
        require(status in (301, 302, 303, 307, 308) and location
                and not re.search(r"[\s\\#]|(?:^|/)\.\.?(?:/|$)", location)
                and "%" not in location.partition("?")[0], "script_redirect")
        # The static, cookie-free loader can return a same-path FPS flag
        # before the tag-host redirect. Never accept it from a browser URL.
        if (status == 302 and target == LIVE + "/z2lt/"
                and re.fullmatch(r"/z2lt/\?fps=[A-Za-z0-9_-]{1,3}", location)):
            target = LIVE + location
            continue
        if "?" in location:
            # The public gateway sometimes redirects the loader to the canonical
            # tag host. Rebuild a GET from the validated tag ID only.
            require(kind == "gateway" and target.startswith(LIVE + "/z2lt/")
                    and location.partition("?")[0] == "https://www.googletagmanager.com/gtag/js",
                    "script_redirect_query")
        try:
            next_kind, next_url = _script_target(urljoin(target, location))
        except ValueError:
            raise Stop("script_redirect") from None
        require(next_kind == kind and next_url and kind in ("clarity", "beacon", "gateway"),
                "script_redirect_target")
        target = next_url
    mime = headers.get("content-type", "").partition(";")[0].strip().lower()
    require(mime in ("text/javascript", "application/javascript", "application/x-javascript")
            and 0 < len(body) <= 4_194_304, "script_response")
    safe = {k: headers[k] for k in ("access-control-allow-origin", "cross-origin-resource-policy")
            if k in headers}
    await route.fulfill(status=200, content_type=mime, headers=safe, body=body)
    return kind, len(visited) - 1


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
        if req.resource_type == "script":
            try:
                kind, _ = await serve_script(route)
            except Stop:
                row["errors"] += 1
                return await route.abort()
            if kind == "beacon":
                row["beacon_script"] = True
            return
        rum = is_rum(req.url)
        if rum and req.method == "POST":
            row["beacon_attempt"] = True
        # Do not relay diagnostics or telemetry. No production API submissions.
        if same and not rum and req.method=="GET" and not u.query and (
                req.url == url or (req.resource_type in ("image","font","stylesheet")
                  and not u.path.startswith(("/api/", "/cdn-cgi/"))) or u.path == "/api/google-reviews"):
            res = await route.fetch(max_redirects=0, timeout=12000)
            if 300 <= res.status < 400:
                row["errors"] += 1
                return await route.abort()
            return await route.fulfill(response=res)
        if req.is_navigation_request():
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
        row["executed"], row["beacon_executed"] = await execution_evidence(session,url)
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


async def run_live(stage, *, settings=None):
    from pages_rollback import PagesRollback
    from playwright.async_api import async_playwright
    # The guard retains the bearer privately. Never pass it to Git or browser children.
    guard = PagesRollback.from_env(settings)
    sha = guard.candidate_sha
    routes, expected = contract()
    require((OBSERVE in expected) == (stage=="report-only"), "stage")
    require(subprocess.check_output(["git","rev-parse","HEAD"], cwd=ROOT, text=True).strip() == sha
            and expected.get("x-hfla-revision") == sha, "revision")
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
        settings = dict(os.environ)
        os.environ.pop("CLOUDFLARE_API_TOKEN", None)
        outcome = asyncio.run(run_live(args.watch_production, settings=settings))
        print(json.dumps(outcome))
        raise SystemExit(0 if outcome["passed"] else 1)
    except Exception as exc:
        print(json.dumps({"passed":False,"stop":str(exc) if isinstance(exc,Stop) else "check_required"}))
        raise SystemExit(2)
