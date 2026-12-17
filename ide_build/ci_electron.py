"""Prepare the locked native runtime on an isolated GitHub Actions worker."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import urllib.request


def main():
    if os.environ.get("GITHUB_ACTIONS") != "true":
        raise SystemExit("Hosted Actions job required")
    runtime = subprocess.check_output(
        ["node", "-p", "process.platform+'-'+process.arch"], text=True
    ).strip()
    os_name, arch = os.environ["CI_PLATFORM"].split("-", 1)
    expected = {"macos": "darwin", "windows": "win32", "linux": "linux"}[os_name]
    expected += "-" + {"x86_64": "x64", "aarch64": "arm64"}[arch]
    if runtime != expected:
        raise SystemExit("Unexpected Node architecture: " + runtime)
    versions = json.loads(Path("package-lock.json").read_text(encoding="utf-8"))
    version = versions["packages"]["node_modules/electron"]["version"]
    name = f"electron-v{version}-{runtime}.zip"
    sums = json.loads(Path("node_modules/electron/checksums.json").read_text(encoding="utf-8"))
    expected_digest = sums[name]
    cache = Path(os.environ["RUNNER_TEMP"]) / name
    h = hashlib.sha256()
    url = f"https://github.com/electron/electron/releases/download/v{version}/{name}"
    with urllib.request.urlopen(url, timeout=180) as download, cache.open("xb") as output:
        while chunk := download.read(1024 * 1024):
            h.update(chunk)
            output.write(chunk)
    if h.hexdigest() != expected_digest:
        raise SystemExit("Electron failed checksum verification")
    with Path(os.environ["GITHUB_ENV"]).open("a", encoding="utf-8") as out:
        print("OPENSKY_ELECTRON_ZIP=" + str(cache), file=out)
    print("Verified", name, h.hexdigest())


if __name__ == "__main__":
    main()
