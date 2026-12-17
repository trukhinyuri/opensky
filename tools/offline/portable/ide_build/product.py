"""Build an offline native Electron ZIP. No installation, publication or application launch."""
import hashlib
import json
import os
from pathlib import Path
import shutil
from zipfile import ZipFile

from evidence import check_binary, host, local_path, require

NAME = "OpenSky"
TOOLS = {"node", "xcrun", "sips", "iconutil", "codesign", "ditto"}


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def prepare(ws):
    node = ws.run("node", "--version", record=True).strip().lstrip("v")
    require(tuple(map(int, node.split(".")[:2])) >= (22, 13), "Node 22.13 or later is required")
    lock = load(ws.root / "package-lock.json")["packages"]
    for package in ("electron", "electron-builder"):
        installed = load(ws.root / "node_modules" / package / "package.json")
        require(installed["version"] == lock["node_modules/" + package]["version"],
                package + " must match the lockfile")
    ws.env.update(npm_config_audit="false",
                  npm_config_fund="false", npm_config_update_notifier="false")


def electron_archive(ws, os_label, cpu):
    version = load(ws.root / "node_modules/electron/package.json")["version"]
    key = f"electron-v{version}-{os_label}-{cpu}.zip"
    archive = ws.env.get("OPENSKY_ELECTRON_ZIP")
    cache = ws.env.get("ELECTRON_CACHE")
    if not cache and not archive:
        # Use only the platform's existing, read-only Electron archive cache.
        # The build process keeps its disposable HOME and never installs a runtime.
        if os.name == "posix":
            import pwd
            home = Path(pwd.getpwuid(os.getuid()).pw_dir)
            cache = home / ("Library/Caches/electron" if os_label == "darwin" else ".cache/electron")
        elif os.environ.get("LOCALAPPDATA"):
            cache = Path(os.environ["LOCALAPPDATA"]) / "electron/Cache"
    archives = [Path(archive)] if archive else []
    if not archive and cache:
        archives = [Path(cache) / key, *Path(cache).glob("*/" + key)]
    sums = load(ws.root / "node_modules/electron/checksums.json")
    require(key in sums, "No pinned Electron runtime for " + key)
    for path in archives:
        if path.is_file() and path.name == key:
            h = hashlib.sha256()
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(512 * 1024), b""):
                    h.update(chunk)
            if h.hexdigest() == sums[key]:
                return path.resolve()
    raise ValueError("Pre-provision a matching verified archive for " + key)


def build(ws, variant, component):
    require(component == "product", "Unknown component")
    system, architecture = host().split("-", 1)
    cpu = {"x86_64": "x64", "aarch64": "arm64", "x86_32": "ia32",
           "armv7": "armv7l"}.get(architecture, architecture)
    electron_os = {"windows": "win32", "macos": "darwin", "linux": "linux"}[system]
    flag = {"windows": "--win", "macos": "--mac", "linux": "--linux"}[system]
    runtime = electron_archive(ws, electron_os, cpu)
    pkg = load(ws.root / "package.json")
    conf = pkg["build"]
    conf["publish"] = None
    conf["electronDist"] = str(runtime)
    conf["npmRebuild"] = False
    conf["directories"] = {**conf.get("directories", {}), "output": "dist"}
    conf["compression"] = "store" if variant == "dev" else "maximum"
    conf["artifactName"] = "OpenSky-" + variant + "-${version}-${os}-${arch}.${ext}"
    if system == "macos":
        conf["mac"]["identity"] = "-"
        conf["mac"]["notarize"] = False
        if (ws.root / "native/Glass.m").is_file():
            ws.run("xcrun", "--sdk", "macosx", "clang", "-fobjc-arc", "-Wall", "-Wextra", "-Werror",
                   "-O0" if variant == "dev" else "-Oz", "-mmacosx-version-min=13.0", "-dynamiclib",
                   "-framework", "AppKit", "-framework", "QuartzCore", "-install_name",
                   "@rpath/OpenSkyGlass.dylib", "native/Glass.m", "-o", "OpenSkyGlass.dylib")
            conf.setdefault("extraResources", []).append("OpenSkyGlass.dylib")
    if system == "macos":
        package = pkg.get("productName") or pkg["name"]
        icons = ws.root / (package + ".iconset")
        icons.mkdir()
        for size in (16, 32, 128, 256, 512):
            for scale, suffix in ((1, ""), (2, "@2x")):
                side = size * scale
                destination = icons / f"icon_{size}x{size}{suffix}.png"
                ws.run("sips", "-z", side, side, "assets/icon.png", "--out", destination)
        ws.run("iconutil", "-c", "icns", icons)
        conf["mac"]["icon"] = package + ".icns"
    (ws.root / "package.json").write_text(json.dumps(pkg, indent=2), encoding="utf-8")
    target = "--dir" if system == "macos" else "zip"
    ws.run("node", "node_modules/electron-builder/cli.js", flag, target, "--" + cpu, "--publish", "never")
    if system == "macos":
        bundles = list((ws.root / "dist").glob("mac*/*.app"))
        require(len(bundles) == 1 and bundles[0].stem == package, "Unexpected packaged application")
        ws.run("codesign", "--verify", "--strict", "--deep", bundles[0])
        dest = ws.root / "dist" / f"{package}-{variant}-{pkg['version']}-mac-{cpu}.zip"
        ws.run("ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", bundles[0], dest)
    archives = list((ws.root / "dist").glob("*.zip"))
    require(len(archives) == 1, "Expected one native ZIP")
    with ZipFile(archives[0]) as z:
        require(z.testzip() is None, "Corrupt Electron ZIP")
        files = z.namelist()
        require(any(n.lower().endswith("resources/app.asar") for n in files), "Missing asar")
        expected = pkg.get("productName") or pkg["name"]
        if system == "linux":
            expected = conf.get("linux", {}).get("executableName", pkg["name"])
        elif system == "windows":
            expected += ".exe"
        matches = [p for p in files if p.split("/")[-1] == expected and
                   (system != "macos" or ".app/Contents/MacOS/" in p)]
        require(len(matches) == 1, "Cannot identify application executable")
        binary = ws.work / "native-binary"
        with z.open(local_path(matches[0]).as_posix()) as src, binary.open("xb") as dst:
            shutil.copyfileobj(src, dst)
        check_binary(binary)
    ws.put(archives[0], archives[0].name)


def test(ws, action, component):
    require(component == "product", "Unknown component")
    profile = "coverage" if action in ("coverage", "release_check") else "unit"
    output = Path(os.environ["TEST_UNDECLARED_OUTPUTS_DIR"])
    # Keep a complete machine-readable report even when this coverage gate is red.
    try:
        ws.run("node", "ide_build/unit-coverage.cjs", profile,
               extra={"TEST_UNDECLARED_OUTPUTS_DIR": str(output)})
    finally:
        # A nonzero exit must still expose the per-file denominators to the IDE.
        artifacts = list(output.glob("unit-*/report.json"))
        if len(artifacts) == 1:
            data = load(artifacts[0])
            note = data["summary"]
            print("V8 profile", note["node"], note["fingerprint"], flush=True)
            print("V8 totals", json.dumps(note["totals"], sort_keys=True), flush=True)
            for entry in data["results"]:
                if entry["missedBranches"]:
                    missed = [row for row in entry.get("branchPositions", []) if not row["hits"]]
                    print("V8 unresolved", entry["file"], entry["missedBranches"][:12], missed[:8], flush=True)
            for entry in data["results"]:
                print("V8 file", entry["file"], entry["branch"]["covered"], entry["branch"]["total"],
                      entry["function"]["covered"], entry["function"]["total"], flush=True)
    candidates = list(output.glob("unit-*/report.json"))
    require(len(candidates) == 1, "Expected a single Node test report")
    summary = load(candidates[0])["summary"]
    require(summary.get("passed") and summary["mode"] == profile, "Test receipt mismatch")
    print(json.dumps(summary["counts"], sort_keys=True))
    if profile == "coverage":
        require(summary.get("complete"), "Incomplete native test coverage")
        ws.metric("javascript", candidates[0], summary["totals"])
    if action == "release_check":
        ws.run("node", "node_modules/prettier/bin/prettier.cjs", "--check", "app", "scripts", "test", "package.json")
