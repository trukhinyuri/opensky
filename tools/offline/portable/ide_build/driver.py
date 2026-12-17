"""Bazel-only builder and test entry point. Each product has a fixed list of actions."""
from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from python.runfiles import Runfiles
from evidence import check_host, digest, host, inspect, local_path, require, write_archive
import product


def runfile(key):
    path = Runfiles.Create().Rlocation(key)
    require(path and Path(path).is_file(), "Missing runfile: " + key)
    return Path(path).absolute()


def materialize(root, index, from_runfiles):
    """Materialize only declared inputs, including on manifest-only Windows hosts."""
    manifest = runfile(index) if from_runfiles else Path(index)
    paths = json.loads(manifest.read_text(encoding="utf-8"))
    names = [item[0] for item in paths]
    require(names and names == sorted(set(names)), "Malformed input list")
    reader = Runfiles.Create() if from_runfiles else None
    h = hashlib.sha256()
    for name, execution_path, logical_path in paths:
        relative = local_path(name)
        source = Path(reader.Rlocation(logical_path)) if reader else Path(execution_path)
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(source, target)
        h.update(name.encode("utf-8") + b"\0" + bytes.fromhex(digest(target)))
    return h.hexdigest()


def isolated_environment(work):
    # Bazel may hide USERPROFILE on Windows. Electron inputs are declared
    # explicitly and the test needs no account home or user package manager.
    allowed = ("PATH", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC",
               "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "DEVELOPER_DIR",
               "SDKROOT", "ELECTRON_CACHE", "ELECTRON_BUILDER_CACHE", "OPENSKY_ELECTRON_ZIP")
    env = {key: os.environ[key] for key in allowed if os.environ.get(key)}
    search = [env.get("PATH", os.defpath)]
    if os.name != "nt":
        search += ["/opt/homebrew/bin", "/usr/local/bin"]
    env["PATH"] = os.pathsep.join(search)
    for key, child in (("HOME", "home"), ("USERPROFILE", "home"), ("TMPDIR", "temp"),
                       ("TMP", "temp"), ("TEMP", "temp"), ("LOCALAPPDATA", "local"),
                       ("APPDATA", "roaming"), ("XDG_CONFIG_HOME", "config"),
                       ("XDG_DATA_HOME", "data"), ("XDG_CACHE_HOME", "cache"), ("GOCACHE", "gocache")):
        folder = work / child
        folder.mkdir(exist_ok=True)
        env[key] = str(folder)
    env.update(CI="true", LANG="C.UTF-8", LC_ALL="C", PYTHONDONTWRITEBYTECODE="1",
               GOWORK="off", GOPROXY="off", GOTOOLCHAIN="local", GOENV="off",
               CARGO_NET_OFFLINE="true", CARGO_BUILD_JOBS="1", RUSTUP_AUTO_INSTALL="0", BUN_CONFIG_NO_AUTO_INSTALL="1",
               CSC_IDENTITY_AUTO_DISCOVERY="false", npm_config_offline="true",
               GOMAXPROCS="2", GIT_TERMINAL_PROMPT="0")
    return env


class Workspace:
    def __init__(self, work):
        self.work = work
        self.root = work / "src"
        self.payload = work / "payload"
        self.root.mkdir()
        self.payload.mkdir()
        self.env = isolated_environment(work)
        self.results = {}

    def run(self, *args, extra=None, cwd=None, record=False):
        require(args[0] in product.TOOLS, "Unrecognized build tool")
        executable = shutil.which(args[0], path=self.env["PATH"])
        require(executable is not None, "Missing SDK command: " + args[0])
        with tempfile.TemporaryFile("w+", encoding="utf-8", errors="replace") as log:
            try:
                result = subprocess.run(
                    [executable, *map(str, args[1:])], cwd=cwd or self.root,
                    env={**self.env, **(extra or {})}, check=True,
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE if record else log,
                    stderr=log, shell=False, text=True, encoding="utf-8", errors="replace",
                )
            except subprocess.CalledProcessError:
                log.seek(0)
                lines = [s.strip() for s in log if s.strip()]
                # Keep both the first diagnostic and the final summary in the IDE.
                errors = [s for s in lines if any(x in s.lower() for x in
                          ("error", "failed", "not found", "not installed", "cannot", "missing"))]
                for line in dict.fromkeys(errors[:5] + lines[-6:]):
                    print(line[:320], file=sys.stderr)
                raise
            log.seek(0)
            text = log.read()
            cargo = re.findall(r"test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored", text)
            if cargo:
                print("Cargo tests (passed, failed, ignored):",
                      [sum(map(int, column)) for column in zip(*cargo)], flush=True)
            if args[0] == "go" and len(args) > 1 and args[1] == "test":
                print("Go packages passing tests:", len(re.findall(r"^ok\s", text, re.M)), flush=True)
            if args[0] == "node" and "--test" in args:
                print("\n".join(s for s in text.splitlines() if re.match(r"^(?:#|ℹ) (tests|pass|fail|skipped) ", s)))
            if args[0] in ("bun", "bash"):
                for line in text.splitlines()[-14:]:
                    if re.search(r"\b(passed|pass|failed|skipped|fail|completed)\b", line, re.I):
                        print(line[:200])
            return result.stdout if record else ""

    def put(self, path, name):
        require(path.is_file() and not path.is_symlink(), "Missing or linked build output: " + str(path))
        dest = self.payload / local_path(name)
        dest.parent.mkdir(parents=True, exist_ok=True)
        require(not dest.exists(), "Duplicate output: " + name)
        shutil.copy(path, dest)

    def metric(self, label, raw, totals):
        directory = os.environ.get("TEST_UNDECLARED_OUTPUTS_DIR")
        require(directory, "Coverage must run under bazel test")
        folder = Path(directory)
        folder.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(raw, folder / raw.name)
        self.results[label] = totals
        (folder / "coverage.json").write_text(json.dumps(self.results, indent=2), encoding="utf-8")
        print(json.dumps({label: totals}, sort_keys=True))

    def check_metrics(self):
        require(self.results, "Coverage was not measured")
        missing = []
        for language, totals in self.results.items():
            for kind, data in totals.items():
                if not data or data["total"] == 0 or data["total"] != data["covered"]:
                    missing.append(language + "/" + kind)
        require(not missing, "Incomplete instrumented coverage: " + ", ".join(missing))


def contract(ws):
    from evidence import windows_architecture
    for number, expected in ((0x014C, "x86_32"), (0x8664, "x86_64"),
                             (0x01C4, "arm"), (0xAA64, "aarch64")):
        for reported in ("", expected):
            require(windows_architecture(0, number, reported) == expected, "Native Windows evidence")
    for process_id, native_id, reported in (
        (0x8664, 0xAA64, "x86_64"), (0x014C, 0x8664, ""), (0, 0, ""),
        (0, 0xFFFF, "aarch64"), (0, 0x8664, "aarch64"), (0, 0xAA64, "x86_64"),
    ):
        try:
            windows_architecture(process_id, native_id, reported)
        except ValueError:
            continue
        raise AssertionError("Conflicting or unsupported Windows evidence passed")
    print("Windows machine contract: 8 accepted and 6 rejected", flush=True)
    from evidence import binary_platform, summarize_go, summarize_lcov
    import struct
    from zipfile import ZipFile
    for bad in ("", "../outside", "a/../x", "/root", "drive:c", "a\\b", "a//b"):
        try:
            local_path(bad)
        except ValueError:
            continue
        raise AssertionError("Path accepted: " + bad)
    example = ws.work / "sample"
    for magic, wanted in (
        (b"\x7fELF\x02\x01" + bytes(12) + b"\xb7\x00", "linux-aarch64"),
        (b"\xcf\xfa\xed\xfe" + struct.pack("<I", 0x1000007), "macos-x86_64"),
        (b"MZ" + bytes(58) + struct.pack("<I", 64) + b"PE\0\0\x64\x86", "windows-x86_64"),
    ):
        example.write_bytes(magic + bytes(64))
        require(binary_platform(example) == wanted, "Machine header verification failed")
    example.write_text("SF:src/a\nDA:1,1\nDA:1,0\nDA:2,0\nBRDA:2,0,1,-\nend_of_record\n", encoding="utf-8")
    report = summarize_lcov(example)
    require(report["lines"] == {"covered": 1, "total": 2} and report["functions"] is None, "LCOV counts")
    example.write_text("mode: atomic\nx.go:4.3,8.2 3 1\nx.go:9.3,12.3 2 0\n", encoding="utf-8")
    require(summarize_go(example)["statements"] == {"covered": 3, "total": 5}, "Go statement counts")
    ws.put(example, "sample")
    dest = ws.work / "example.zip"
    write_archive(dest, ws.payload, dict(project="sample", component="sample", platform=host(),
                  variant="dev", input_sha256="local", publication="disabled"))
    inspect(dest, "sample", "dev", "sample", "local")
    with ZipFile(dest, "a") as z:
        z.writestr("not-in-manifest", "must fail")
    try:
        inspect(dest, "sample", "dev", "sample")
    except ValueError:
        return
    raise AssertionError("An unexpected file escaped verification")


def main():
    action, *args = sys.argv[1:]
    if action == "inspect":
        archive, variant, component = args
        path = runfile(archive)
        print(json.dumps(inspect(path, product.NAME, variant, component), indent=2))
        print("Local candidate", path.resolve())
        return
    require(action in ("build", "tests", "coverage", "contract", "component", "release_check"),
            "Unknown build action")
    if action == "build":
        index, variant, component, platform_id, output = args
        require(variant in ("dev", "release", "latest"), "Unknown build variant")
    else:
        index, component, platform_id, *candidate = args
    check_host(platform_id)
    with tempfile.TemporaryDirectory(dir=os.getenv("TEST_TMPDIR"), prefix="ide-") as scratch:
        ws = Workspace(Path(scratch).resolve())
        source = materialize(ws.root, index, action != "build")
        print(json.dumps(dict(project=product.NAME, action=action, component=component,
                              platform=host(), input_sha256=source)), flush=True)
        if action == "contract":
            contract(ws)
            return
        product.prepare(ws)
        if action == "build":
            product.build(ws, variant, component)
            record = dict(project=product.NAME, variant=variant, component=component,
                          input_sha256=source, platform=host(), publication="disabled")
            write_archive(Path(output), ws.payload, record)
            inspect(Path(output), product.NAME, variant, component, source)
            return
        if action in ("release_check", "component"):
            require(len(candidate) == 1, "Expected one independently built archive")
            result = inspect(runfile(candidate[0]), product.NAME, "release", component, source)
            print(json.dumps(result, sort_keys=True))
        product.test(ws, action, component)
        if action == "coverage":
            ws.check_metrics()
        if action == "release_check":
            # A candidate can be inspected independently of this local verification.
            # Nothing is published or installed, even if this test passes.
            print("Local release checks completed for", result["sha256"])


if __name__ == "__main__":
    main()
