"""Synthetic V2 regression. Run python -I -B tests/api/submit-guard.py [--dist dist].

No server, provider, CRM or analytics calls. Browser traffic is intercepted before
navigation. The response barrier models time in flight, not backend persistence.
"""
import argparse
import contextlib
from datetime import date, timedelta
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ORIGIN = "https://happyfacesla.com"
PLANNER, CONTACT = "/plan-my-party/", "/contact/"
WIDGET_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
WIDGET = """(() => {
  const callbacks = new Map();
  window.turnstile = {
    render(host, options) {
      const id = String(callbacks.size + 1);
      callbacks.set(id, options.callback);
      this.reset(id);
      return id;
    },
    reset(id) { callbacks.get(id)('LOCAL-ONLY'); }
  };
})()"""
RECEIPT = dict(ok=True, received=True, persisted=True, duplicate=False, conversion_eligible=False,
               leadId="synthetic-local", lead_id="synthetic-local", website_lead_id="synthetic-local")
EMAIL, NOTES = "fixture@example.test", "Private draft fixture"
AFTER = "Late answer fixture"
SELECTOR = {"guided": "form[data-planner]", "quick": "form[data-intake-v2]:not([data-planner])",
            "contact": "form[data-intake-v2]"}
MIME = {".js": "application/javascript", ".css": "text/css", ".webp": "image/webp",
        ".ico": "image/x-icon", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2"}
CASES = ("success", "interrupted", "before-send", "late-change", "header", "secondary")


def require(ok, reason):
    if not ok:
        raise AssertionError(reason)


def approved_queue():
    # Independently resolve the reviewed public destination before reading the page.
    queue = subprocess.check_output([
        "node", "--permission", "--allow-fs-read=src/measurement/destination.mjs",
        "--allow-fs-read=artifacts/seo_baseline/raw/html/contact.html",
        "--allow-fs-read=artifacts/seo_baseline/raw/lighthouse/contact_desktop_run1.json",
        "--input-type=module", "-e",
        "import {approvedDestination} from './src/measurement/destination.mjs';"
        "process.stdout.write(approvedDestination().queue)",
    ], cwd=Path(__file__).resolve().parents[2], text=True, timeout=10,
        env={k: os.environ[k] for k in ("PATH", "SystemRoot") if k in os.environ})
    require(bool(queue), "missing approved queue")
    return queue


@contextlib.contextmanager
def isolated(pw, engine):
    # WebKit on Windows suppresses interception when offline emulation is on.
    # Also deny the transport underneath route interception on both engines.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as dead:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            dead.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        dead.bind(("127.0.0.1", 0))
        proxy = {"server": "http://127.0.0.1:" + str(dead.getsockname()[1])}
        args = ["--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-bypass-list=<-loopback>",
                "--disable-background-networking", "--disable-quic", "--disable-sync"]
        with getattr(pw, engine).launch(proxy=proxy, args=args if engine == "chromium" else []) as browser:
            yield browser


class Replay:
    def __init__(self, ctx, dist, form_name, queue):
        self.ctx, self.dist, self.name = ctx, dist, form_name
        self.queue = queue
        self.path = CONTACT if form_name == "contact" else PLANNER
        self.endpoint = "/api/quote-request" if form_name == "guided" else "/api/lead"
        self.documents = 0
        self.posts, self.pending, self.faults, self.responses, self.failed = [], [], [], [], []
        self.aborted = None
        policy = (dist / "_headers").read_text("utf8").splitlines()
        self.csp = policy[policy.index(self.path) + 1].removeprefix("  Content-Security-Policy: ")
        require("default-src 'self'" in self.csp, "missing page policy")
        self.html = (dist / self.path.strip("/") / "index.html").read_bytes()
        require(b"data-intake-v2" in self.html and b"data-demo" not in self.html
                and re.search(rb'data-sitekey="[^"]+"', self.html), "expected compiled V2 test build")
        ctx.set_default_timeout(4500)
        ctx.route("**/*", self.route)
        ctx.route_web_socket("**/*", lambda ws: (self.faults.append("socket"), ws.close()))
        ctx.on("weberror", lambda _: self.faults.append("script"))
        ctx.on("response", lambda response: self.responses.append(response))
        ctx.on("requestfailed", lambda request: self.failed.append(request))
        ctx.add_init_script("document.addEventListener('securitypolicyviolation',()=>window.policyError=true)")
        self.page = ctx.new_page()
        self.form = self.page.locator(SELECTOR[form_name] + "[data-mounted]")

    def route(self, route):
        req = route.request
        path = urlsplit(req.url).path
        if req.method == "GET":
            if (req.url == ORIGIN + "/api/measurement-policy" and req.resource_type == "fetch"
                    and "referer" not in req.headers and req.post_data is None):
                return route.fulfill(json={"california": False, "gpc": False}, headers={"cache-control": "no-store"})
            if req.url == WIDGET_URL and req.resource_type == "script":
                return route.fulfill(body=WIDGET, content_type=MIME[".js"])
            if req.url == ORIGIN + self.path and req.resource_type == "document":
                self.documents += 1
                return route.fulfill(body=self.html, content_type="text/html; charset=utf-8",
                                     headers={"content-security-policy": self.csp})
            if req.url == ORIGIN + path and (path.startswith("/_astro/") or path == "/favicon.ico"):
                asset = (self.dist / path[1:]).resolve()
                if asset.is_relative_to(self.dist) and asset.is_file() and asset.suffix in MIME:
                    return route.fulfill(body=asset.read_bytes(), content_type=MIME[asset.suffix])
        if req.method == "POST" and req.url == ORIGIN + self.endpoint and req.resource_type == "fetch":
            self.posts.append(req.post_data_json)
            self.pending.append(route)
            return
        self.faults.append("unexpected-request")
        route.abort("blockedbyclient")

    def verify(self):
        require(not self.faults and not self.page.evaluate("!!window.policyError"), "unexpected transport or script")
        require(not self.pending and self.failed == ([self.aborted] if self.aborted else []), "unexpected failure")
        require(self.responses and not any(r.server_addr() for r in self.responses), "remote response")
        require(self.page.evaluate("""async ([queue,marks]) => {
          const scripts = document.querySelectorAll('script[data-cpf-mode][data-queue]');
          if (!queue || scripts.length !== 1 || scripts[0].dataset.queue !== queue) return false;
          const contents = [location.href, document.cookie, history.state, window.name,
            localStorage, sessionStorage, window[queue] || []];
          for (const {name} of await indexedDB.databases()) {
            const open = indexedDB.open(name);
            const db = await new Promise((ok, fail) => {
              open.onsuccess=()=>ok(open.result); open.onerror=()=>fail();
            });
            for (const store of db.objectStoreNames) {
              const read = db.transaction(store).objectStore(store).getAll();
              contents.push(await new Promise((ok, fail) => {
                read.onsuccess=()=>ok(read.result); read.onerror=()=>fail();
              }));
            }
            db.close();
          }
          const text = JSON.stringify(contents);
          return marks.every(m => !text.includes(m) && !text.includes(encodeURIComponent(m)));
        }""", [self.queue, [EMAIL, NOTES, AFTER, "FixtureCity", "LOCAL-ONLY"]]),
                "unverified queue or private answers in storage or telemetry")

    def field(self, name):
        return self.form.locator(f"[name={name}]")

    def prepare(self):
        p, f = self.page, self.form
        p.goto(ORIGIN + self.path)
        if p.locator("#hfla-choice [data-reject]").is_visible():
            p.locator("#hfla-choice [data-reject]").click()
        if self.name == "quick":
            p.locator("details.v2-quick > summary").click()
        f.wait_for()
        require(f.get_attribute("action") == self.endpoint, "form action")

        def next_step():
            if self.name == "guided":
                f.locator("[data-next]").click()

        self.field("eventType").select_option("birthday-party")
        f.locator('[name=services][value="face-painting"]').check()
        next_step()
        self.field("eventDate").fill(str(date.today() + timedelta(days=45)))
        self.field("timeUnsure").check()
        self.field("city").fill("FixtureCity")
        self.field("zip").fill("90001")
        next_step()
        self.field("children").fill("8")
        next_step()
        self.field("coverageChoice").first.check()
        next_step()
        for name, value in {"firstName": "Test", "lastName": "Synthetic", "email": EMAIL,
                            "specialRequests": NOTES}.items():
            self.field(name).fill(value)
        self.field("consent").check()
        p.wait_for_function("()=>!!window.turnstile")
        self.send = f.locator("[data-send]")
        self.original = self.answers()

    def answers(self):
        return self.form.evaluate("""f => [...f.querySelectorAll('input[name],select[name],textarea[name]')]
          .filter(e=>!e.closest('[data-challenge]'))
          .map(e=>[e.name,e.value,e.checked,e.disabled,e.readOnly])""")

    def submit(self):
        self.send.focus()
        self.page.keyboard.press("Enter")

    def wait_post(self):
        for _ in range(100):
            if self.pending:
                break
            self.page.wait_for_timeout(20)
        require(len(self.pending) == 1, "missing or duplicate POST")
        body = self.posts[-1]
        require(body["source_page"] == self.path and body["intakeVersion"] == "2" and body["email"] == EMAIL
                and body["specialRequests"] == NOTES and body["cf-turnstile-response"] == "LOCAL-ONLY"
                and body["consent"] is True and body["services"] == ["face-painting"], "wrong snapshot")

    def release(self, interrupted=False):
        route = self.pending.pop()
        if interrupted:
            self.aborted = route.request
            route.abort("connectionreset")
        else:
            route.fulfill(json=RECEIPT, headers={"cache-control": "no-store"})

    def receipt(self):
        ok = self.form.locator("[data-success]")
        ok.wait_for()
        require(ok.evaluate("""el=>el===document.activeElement && el.getAttribute('role')==='status'
            && el.getBoundingClientRect().top>=0 && el.getBoundingClientRect().bottom<=innerHeight
            && el.textContent.includes('Your date is not reserved yet')"""), "receipt")
        require(not self.form.locator("[data-error]").text_content().strip(), "stale alert")

    def point(self, selector):
        el = self.form.locator(selector).first
        el.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
        box = el.bounding_box()
        require(box and box["height"] > 0 and box["width"] > 0, "hidden interaction target")
        x, y = box["x"] + box["width"]/2, box["y"] + box["height"]/2
        if self.page.viewport_size["width"] < 500:
            self.page.touchscreen.tap(x, y)
        else:
            self.page.mouse.click(x, y)

    def progress(self):
        return self.form.evaluate("""f => {
          const root = f.matches('[aria-busy=true]') || !!f.querySelector('[aria-busy=true]');
          const live = [...document.querySelectorAll('[role=status],[aria-live=polite],[aria-live=assertive]')]
            .some(el=>el.getClientRects().length && !el.closest('[inert],[aria-hidden=true]')
              && /sending|submitting|please wait|in progress|checking your/i.test(el.textContent));
          return [root,live];
        }""")

    def success(self, errors):
        self.submit()
        self.wait_post()
        busy, live = self.progress()
        if not busy:
            errors.append("missing-busy")
        if not live:
            errors.append("missing-live-progress")
        locked = self.form.evaluate("""f=>[...f.querySelectorAll('input,textarea,select,button')]
          .filter(e=>e.getClientRects().length && !e.closest('[data-challenge]'))
          .every(e=>e.matches(':disabled') || e.closest('[inert]') ||
            (e.matches('textarea,input:not([type=checkbox]):not([type=radio])') && e.readOnly))""")
        if not locked:
            errors.append("controls-editable")
        require(self.send.is_disabled() and not self.form.locator("[data-success]").is_visible(), "premature receipt")
        self.point("[data-send]")
        if self.name == "guided":
            self.point("[data-back]")
            self.point("[data-edit]")
            require(self.form.locator('[data-panel="5"]').is_visible(), "escaped review")
        self.point("[name=email]")
        self.page.keyboard.press("Home")
        self.page.keyboard.type("new")
        self.page.keyboard.press("Enter")
        self.point("[name=specialRequests]")
        self.page.keyboard.type("edit")
        self.page.keyboard.press("Escape")
        if self.field("email").input_value() != EMAIL or self.field("specialRequests").input_value() != NOTES:
            errors.append("accepted-late-edit")
        self.page.locator("#hfla-manage").click()
        self.page.locator("#hfla-choice [data-reject]").click()
        require(self.page.locator("#hfla-choice").is_hidden() and len(self.posts) == 1, "privacy or duplicate")
        self.release()
        self.receipt()
        require(self.progress() == [False, False] and len(self.posts) == 1, "receipt remained busy or duplicate")

    def interrupted(self, errors):
        self.submit()
        self.wait_post()
        self.release(interrupted=True)
        self.page.wait_for_function("f=>f.querySelector('[data-error]').textContent.trim() && "
                                    "!f.querySelector('[data-send]').disabled", arg=self.form.element_handle())
        alert = self.form.locator("[data-error]")
        require(alert.is_visible() and alert.get_attribute("role") == "alert" and self.progress() == [False, False]
                and self.answers() == self.original and not self.form.locator("[data-success]").is_visible(),
                "lost draft or incorrect error state")
        if not self.form.evaluate("f=>[f.querySelector('[data-error]'),f.querySelector('[data-send]')]"
                                  ".includes(document.activeElement)"):
            errors.append("unfocused-error")
        self.field("specialRequests").fill(AFTER)
        self.submit()
        dialog = self.page.locator("dialog[data-attempt-choice]")
        dialog.wait_for()
        require(dialog.locator("[data-cancel]").evaluate("el=>el===document.activeElement"), "default cancel")
        self.page.keyboard.press("Escape")
        dialog.wait_for(state="detached")
        self.page.wait_for_function("b=>!b.disabled", arg=self.send.element_handle())
        require(self.send.evaluate("el=>el===document.activeElement") and self.progress() == [False, False]
                and self.field("specialRequests").input_value() == AFTER and len(self.posts) == 1, "cancel recovery")
        self.field("specialRequests").fill(NOTES)
        require(self.answers() == self.original, "disabled controls changed")
        self.submit()
        self.wait_post()
        require(len(self.posts) == 2 and self.posts[0]["quoteRequestIdempotencyKey"] ==
                self.posts[1]["quoteRequestIdempotencyKey"], "retry identity")
        self.release()
        self.receipt()

    def before_send(self, errors):
        # Defer only the continuation of the real digest, as in consent-in-flight.py.
        self.page.evaluate("""() => {
          const digest=crypto.subtle.digest.bind(crypto.subtle);
          crypto.subtle.digest=async (...args)=>{
            const result=await digest(...args);
            crypto.subtle.digest=digest;
            await new Promise(resolve=>window.resumeSubmit=resolve);
            return result;
          };
        }""")
        self.submit()
        self.page.wait_for_function("()=>!!window.resumeSubmit")
        require(not self.posts, "premature send")
        if self.progress() != [True, True]:
            errors.append("digest-unannounced")
        self.field("specialRequests").evaluate("el=>el.value=" + repr(AFTER))
        self.page.evaluate("window.resumeSubmit()")
        for _ in range(120):
            if self.pending or self.send.is_enabled():
                break
            self.page.wait_for_timeout(25)
        if self.pending:
            errors.append("stale-dispatch")
            self.release(interrupted=True)
            self.form.locator("[data-error]").wait_for()
        require(self.send.is_enabled() and self.field("specialRequests").input_value() == AFTER
                and self.form.locator("[data-error]").is_visible() and self.progress() == [False, False],
                "no review after mutation")

    def late_change(self, errors):
        self.submit()
        self.wait_post()
        self.form.evaluate("f=>f.reset()")
        if self.field("email").input_value() != EMAIL or self.field("specialRequests").input_value() != NOTES:
            errors.append("reset-during-send")
        self.field("specialRequests").evaluate("(el,v)=>el.value=v", AFTER)
        self.release()
        self.page.wait_for_function("""f=>!f.querySelector('[data-send]').disabled ||
            !!f.querySelector('[data-success]').getClientRects().length ||
            !!f.querySelector('[data-error]').textContent.trim()""", arg=self.form.element_handle())
        if not self.form.evaluate("""(f,v)=>[...document.querySelectorAll('textarea,input,[role=status],[role=alert]')]
             .some(e=>e.getClientRects().length && (e.value===v || e.textContent.includes(v)))""", AFTER):
            errors.append("lost-unsent-edit")
        if not self.page.evaluate("""()=>[...document.querySelectorAll('[role=status],[role=alert],[aria-live]')]
              .some(el=>el.getClientRects().length && /change|edit|unsent|original|not included/i.test(el.textContent))"""):
            errors.append("unsent-edit-unexplained")
        require(len(self.posts) == 1 and self.progress() == [False, False], "duplicate or busy after change")

    def self_link(self, secondary, errors):
        p, f = self.page, self.form
        other = PLANNER if self.path == CONTACT else CONTACT
        require(p.locator(f'body > header nav a[href="{other}"]:visible').count() == 1, "other destination")
        section = ('nav[aria-label="Breadcrumb"]' if self.path == CONTACT else "footer") if secondary else "body > header nav"
        name = "Contact" if self.path == CONTACT else "Plan My Party"
        link = p.locator(section).get_by_role("link", name=name, exact=True)
        require(link.count() == 1, "self-link missing")
        if secondary:
            link.click()
        else:
            link.focus()
            p.keyboard.press("Enter")
        p.wait_for_load_state("load")
        p.wait_for_timeout(150)
        if self.documents != 1:
            errors.append("self-link-reloaded")
        if self.answers() != self.original or not self.field("specialRequests").is_visible():
            errors.append("private-draft-lost")
        if not f.evaluate("""f=>{
          const target=document.activeElement;
          const anchor=location.hash && document.getElementById(location.hash.slice(1));
          return [target,anchor].some(e=>e && e!==document.body && e!==document.documentElement &&
            (f.contains(e)||e.contains(f)) && e.getClientRects().length);
        }"""):
            errors.append("missing-in-page-target")
        require(not self.posts and urlsplit(p.url).path == self.path, "navigation side effect")

    def run(self, case):
        self.prepare()
        errors = []
        if case in ("header", "secondary"):
            self.self_link(case == "secondary", errors)
        else:
            getattr(self, case.replace("-", "_"))(errors)
        self.verify()
        return errors


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dist", type=Path, default=Path("dist"))
    parser.add_argument("--engine", choices=("both", "chromium", "webkit"), default="both")
    args = parser.parse_args()
    dist = args.dist.resolve(strict=True)
    queue = approved_queue()
    engines = ("chromium", "webkit") if args.engine == "both" else (args.engine,)
    failed = total = 0
    with sync_playwright() as pw:
        for engine in engines:
            with isolated(pw, engine) as browser:
                for form in SELECTOR:
                    for case in CASES:
                        total += 1
                        mobile = case not in ("secondary", "interrupted")
                        with browser.new_context(offline=engine == "chromium", service_workers="block",
                                accept_downloads=False, has_touch=mobile, is_mobile=mobile,
                                viewport=dict(width=390, height=844) if mobile else dict(width=1440, height=960)) as ctx:
                            try:
                                errors = Replay(ctx, dist, form, queue).run(case)
                            except Exception as exc:
                                tb = exc.__traceback__
                                lines = []
                                while tb:
                                    if tb.tb_frame.f_code.co_filename == __file__:
                                        lines.append(str(tb.tb_lineno))
                                    tb = tb.tb_next
                                errors = [type(exc).__name__, ",".join(lines)]
                                if type(exc) is AssertionError and re.fullmatch(r"[\w /-]{1,60}", str(exc)):
                                    errors.append(str(exc))
                            failed += bool(errors)
                            print("FAIL" if errors else "PASS", engine, form, case, *errors, flush=True)
    print(f"{total} cases, {failed} failed")
    return int(bool(failed) or total != len(engines)*len(SELECTOR)*len(CASES))


if __name__ == "__main__":
    require(sys.dont_write_bytecode and __debug__, "run with python -I -B")
    sys.exit(main())
