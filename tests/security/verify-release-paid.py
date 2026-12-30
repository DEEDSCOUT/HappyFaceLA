"""Run the original, byte-pinned V2 journey with compatible paid-channel labels.

The old placeholder tuple is exercised as an adverse case in campaign-contract.py.
Only the three fixture values differ. No driver, assertion or handler is replaced.
"""
import hashlib
import importlib.util
from pathlib import Path
import re
import sys


def main():
    path = Path("tests/api/v2-conversion.py")
    if not __debug__ or sys.argv[1:] != [path.as_posix()]:
        raise AssertionError("full-journey-required")
    if hashlib.sha256(path.read_bytes()).hexdigest() != "34d18a274deb6f1880ed706870ffb84a677fc0191aae7f5a66347c5c5dc4e991":
        raise AssertionError("unexpected-journey")
    sys.path.insert(0, str(path.resolve().parent))
    sys.argv[:] = [str(path)]
    spec = importlib.util.spec_from_file_location("paid_v2_journey", path)
    journey = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(journey)
    old = dict(utm_source="testsearch", utm_medium="testclick", utm_source_platform="testplatform")
    if not old.items() <= journey.UTMS.items():
        raise AssertionError("unexpected-input")
    journey.UTMS.update(utm_source="Google", utm_medium="cpc", utm_source_platform="Google Ads")
    journey.main()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Preserve the journey's privacy boundary for browser and handler errors.
        code = str(exc) if type(exc) is AssertionError and re.fullmatch("[a-z-]{1,60}", str(exc)) else type(exc).__name__
        trace = exc.__traceback__
        while trace.tb_next:
            trace = trace.tb_next
        sys.exit(f"FAIL local V2 {code} line {trace.tb_lineno}")
