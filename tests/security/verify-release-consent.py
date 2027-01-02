"""Exercise the original twelve cases with the current exact campaign config."""
from itertools import product
from pathlib import Path
import re
import sys
from time import monotonic
from unittest.mock import patch
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from c9consent import offline, production

original_check = offline.verify_queue


class ServiceAssets:
    """Observe real Playwright events without intercepting or replacing a route."""

    def __init__(self):
        self.pending = {}
        self.images = set()
        self.errors = set()

    def start(self, request):
        self.pending[request] = None

    def response(self, response):
        self.pending[response.request] = response.status

    def failed(self, request):
        self.pending.pop(request, None)
        self.errors.add(request.url)

    def finish(self, request):
        if self.pending.pop(request, None) != 200:
            self.errors.add(request.url)
        elif request.resource_type == "image":
            self.images.add(request.url)

    def verify(self, expected, decoded):
        required = set(expected)
        missing = (required - self.images) | (required - set(decoded))
        problems = self.errors | missing | {request.url for request in self.pending}
        for url in sorted(problems):
            # Never print query data, origins, or arbitrary failed URLs.
            path = urlsplit(url).path
            if url == offline.ORIGIN + path and re.fullmatch(r"/images/gallery/face-painting/[\w.-]+\.webp", path):
                print("FAIL gallery " + path, file=sys.stderr, flush=True)
        offline.require(not problems, "unfinished-service-assets")
        offline.require(len(expected) == len(required) == 17 and decoded == expected, "gallery-coverage")

    def watch(self, page):
        self.events = {"request": self.start, "response": self.response,
                       "requestfinished": self.finish, "requestfailed": self.failed}
        for event, listener in self.events.items():
            page.on(event, listener)

    def settle(self, page):
        # A quick consent choice can leave lazy images in flight. Scroll as a
        # visitor would and demand successful decode without changing loading
        # attributes, replacing fetches, or excusing any aborted requests.
        deadline = monotonic() + 10
        expected, decoded = page.evaluate("""async () => {
          const images = Array.from(document.querySelectorAll('img[src^="/images/gallery/face-painting/"]'));
          const decoded = [];
          async function visit() {
            for (const image of images) {
              if (!image.complete) {
                image.scrollIntoView({behavior: 'instant', block: 'center'});
                await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
              }
              try { await image.decode(); } catch { continue; }
              if (image.complete && image.naturalWidth && image.naturalHeight) decoded.push(image.currentSrc);
            }
          }
          await Promise.race([visit(), new Promise(done => setTimeout(done, 8000))]);
          return [images.map(image => image.src), decoded];
        }""")
        while self.pending and monotonic() < deadline:
            page.wait_for_timeout(20)
        self.verify(expected, decoded)
        for event, listener in self.events.items():
            page.remove_listener(event, listener)


def verify_queue(commands, measurement, expected, path):
    # The fixture grants exactly one public campaign label. Check the full
    # unmodified command before applying the original pre-campaign contract.
    fixed = dict(send_page_view=False, allow_google_signals=False,
                 allow_ad_personalization_signals=False, allow_enhanced_conversions=False,
                 page_location=offline.ORIGIN + path, page_referrer="", page_title="")
    offline.require(commands[5] == ["config", measurement, {**fixed, "campaign_source": "google"}],
                    "current-campaign-config")
    offline.require(all("campaign_source" not in cmd[2] and "google" not in cmd[2].values()
                        for cmd in commands[6:]), "campaign-leak")
    # Preserve the raw command stream and every original assertion. Only
    # the exact additional field verified above is absent from the old view.
    prior = dict(commands[5][2])
    del prior["campaign_source"]
    legacy = commands[:5] + [commands[5][:2] + [prior]] + commands[6:]
    return original_check(legacy, measurement, expected, path)


def main():
    from playwright.sync_api import Page
    navigate = Page.goto
    verified = []
    pending = {}

    def goto(page, url, *args, **kwargs):
        if urlsplit(url).path == offline.SERVICE:
            production.install_policy(page)
            pending[page] = ServiceAssets()
            pending[page].watch(page)
        elif urlsplit(url).path == offline.PLANNER:
            pending.pop(page).settle(page)
            verified.append(True)
        return navigate(page, url, *args, **kwargs)

    offline.require(__debug__, "optimized-interpreter")
    offline.require(offline.CAMPAIGN == "gclid=TEST-GCLID&utm_source=google", "fixture")
    report = {"cases": []}
    with (patch.object(offline, "verify_queue", verify_queue), patch.object(Page, "goto", goto),
          patch.object(offline, "documents", production.documents)):
        offline.run(report)
    offline.require(len(verified) == 12 and not pending, "gallery-cases")
    cases = report["cases"]
    expected = set(product(((390, 844), (360, 800), (1300, 900)), ("grant", "duplicate", "deny", "gpc")))
    offline.require(len(cases) == 12 and {(tuple(c["viewport"]), c["mode"]) for c in cases} == expected,
                    "missing-case")
    for case in cases:
        offline.require(case["phase"] == "passed" and case["retrySameKey"] and case["refreshDedup"]
                        and case["attempts"] == 2 and case["handoffs"] == case["conversions"]
                        == int(case["mode"] == "grant"), "incomplete-case")
    print("PASS 12 current campaign and consent cases")


if __name__ == "__main__":
    main()
