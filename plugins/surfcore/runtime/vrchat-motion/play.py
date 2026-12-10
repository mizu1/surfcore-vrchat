"""Forward actions from a still-running older SurfCore host to desktop VDVR."""

import argparse
import json
import sys
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

BASE = "http://127.0.0.1:7879"
MAX_BYTES = 8 * 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    # Older hosts supply these flags. The desktop simulator owns the settings.
    parser.add_argument("--height")
    parser.add_argument("--osc-host")
    parser.add_argument("--osc-port")
    args = parser.parse_args()

    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        with opener.open(f"{BASE}/health", timeout=3) as response:
            health = json.loads(response.read(4096))
        if health.get("ok") is not True or health.get("protocol") != "vdvr-desktop-motion/1":
            return {"ok": False, "code": "desktop-unavailable"}
        if args.check:
            return health
        data = sys.stdin.buffer.read(MAX_BYTES + 1)
        if not 0 < len(data) <= MAX_BYTES:
            return {"ok": False, "code": "bad-motion"}
        request = Request(f"{BASE}/play", data=data, headers={"Content-Type": "application/octet-stream"})
        with opener.open(request, timeout=18) as response:
            return json.loads(response.read(4096))
    except HTTPError as error:
        with error:
            try:
                return json.loads(error.read(4096))
            except (ValueError, OSError):
                return {"ok": False, "code": "desktop-unavailable"}
    except (ValueError, OSError, URLError):
        return {"ok": False, "code": "desktop-unavailable"}


if __name__ == "__main__":
    result = main()
    print(json.dumps(result), flush=True)
    sys.exit(0 if result.get("ok") is True else 1)
