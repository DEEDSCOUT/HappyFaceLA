"""Serve the inert V2 demo and actual compiled policy only to the offline UI tests."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import unquote, urlsplit
import mimetypes
import subprocess
import sys

DIST = Path("dist").resolve()
SCRIPTS = ("v2-routes", "v2-mobile-layout", "v2-walkthrough")
assert __debug__ and len(sys.argv) == 2 and sys.argv[1] in SCRIPTS
suite = sys.argv[1]
headers = (DIST / "_headers").read_text("utf8").splitlines()
policies = {}
for i, line in enumerate(headers):
    if line.startswith("/") and headers[i + 1].startswith("  Content-Security-Policy: "):
        assert line not in policies
        policies[line] = headers[i + 1].split(": ", 1)[1]
assert len(policies) == 33 and "form-action 'none'" in policies["/plan-my-party/"]
assert "data-demo" in (DIST / "plan-my-party/index.html").read_text("utf8")


class Demo(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        if self.headers.get("Host") != host or url.scheme or url.netloc or not url.path.startswith("/"):
            return self.send_error(403)
        if url.path == "/api/google-reviews" and not url.query:
            # There is no provider binding in the static demo.
            body, mime = b'{"reviews":[]}', "application/json"
        else:
            file = "404.html" if url.path == "/404" else unquote(url.path[1:])
            path = (DIST / file / ("index.html" if url.path.endswith("/") else "")).resolve()
            if not path.is_relative_to(DIST) or not path.is_file() or url.path.startswith("/api/"):
                return self.send_error(404)
            if path.suffix == ".html" and url.path not in policies:
                return self.send_error(403)
            body = path.read_bytes()
            mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
            if path.suffix in (".js", ".mjs"):
                mime = "text/javascript"
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        if url.path in policies:
            self.send_header("Content-Security-Policy", policies[url.path])
        self.end_headers()
        self.wfile.write(body)


# The existing walkthrough pins its own loopback port. Fail if unavailable.
fixed = suite == "v2-walkthrough"
with ThreadingHTTPServer(("127.0.0.1", 4398 if fixed else 0), Demo) as server:
    host = "127.0.0.1:" + str(server.server_port)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        command = [sys.executable, "-B", "tests/api/" + suite + ".py"]
        if not fixed:
            command.append("http://" + host)
        subprocess.run(command, check=True, timeout=480)
    finally:
        server.shutdown()
        thread.join()
