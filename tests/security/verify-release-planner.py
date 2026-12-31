"""Validate the diagnostic frame and pass each untouched JSON line to the V1 planner test."""
from contextlib import contextmanager
import json
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "api"))
import planner_parent as planner


class Responses:
    def __init__(self, stream):
        self.stream = stream

    def readline(self):
        line = self.stream.readline()
        diagnostic = None
        for outcome in ("issued", "claim"):
            if line == "hfla_handoff_v1 { outcome: '" + outcome + "', count: 1 }\n":
                diagnostic = outcome
                line = self.stream.readline()
                break
        reply = json.loads(line)["reply"]
        expected = None
        if "conversion_permit" in reply:
            planner.require(reply.get("conversion_eligible") is True and bool(reply["conversion_permit"]), "permit")
            expected = "issued"
        elif reply.get("accepted") is True:
            expected = "claim"
        planner.require(diagnostic == expected, "unexpected-diagnostic")
        return line


def main():
    planner.require(__debug__ and len(sys.argv) == 1 and len(planner.CASES) >= 20, "full-planner-only")
    sessions = []

    @contextmanager
    def open_handler(command, **options):
        planner.require(command[1:] == ["--permission", "--allow-fs-read=.", "tests/api/planner-parent.mjs", "--pipe"],
                        "unexpected-handler")
        with subprocess.Popen(command, **options) as child:
            yield SimpleNamespace(stdin=child.stdin, stdout=Responses(child.stdout), kill=child.kill, wait=child.wait)
            planner.require(child.returncode == 0 and child.stdout.read() == "", "extra-handler-output")
            sessions.append(True)

    transport = SimpleNamespace(Popen=open_handler, PIPE=subprocess.PIPE, DEVNULL=subprocess.DEVNULL)
    with patch.object(planner, "subprocess", transport):
        planner.main()
    planner.require(len(sessions) == len(planner.CASES), "missing-planner-case")
    print("PASS", len(sessions), "planner cases with verified diagnostic frames")


if __name__ == "__main__":
    main()
