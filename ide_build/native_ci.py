"""Check a verification branch, pull request test merge or merge group across native hosts.

Only hosted jobs run this file. No publishing, installing an application, changing
a Git ref or calling a hosting API. The owner separately reviews the resulting SHA.
"""
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys

PROJECT = "opensky"
BRANCH = "codex/ci-opensky-1216"
REPOSITORY_ID = "1498445809"
MATRIX = {
    "macos-aarch64": ("macos-15", "darwin-arm64"),
    "macos-x86_64": ("macos-15-intel", "darwin-x64"),
    "linux-x86_64": ("ubuntu-24.04", "linux-x64"),
    "linux-aarch64": ("ubuntu-24.04-arm", "linux-arm64"),
    "windows-x86_64": ("windows-2025", "win32-x64"),
    "windows-aarch64": ("windows-11-arm", "win32-arm64"),
}
ROOT = Path(__file__).resolve().parent.parent
PORTABLE = ROOT / "tools/offline/portable"
COMPONENTS = []
STEPS = ["contract", "build", "inspect", "tests", "native-coverage", "electron-smoke", "release-check"]


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def event_identity(event, ref, sha, payload):
    """Keep the qualification ref separate from pre-merge evidence for main."""
    check(re.fullmatch("[0-9a-f]{40}", sha) and sha != "0" * 40, "Expected a commit SHA")
    check(str(payload.get("repository", {}).get("id")) == REPOSITORY_ID,
          "Event for another repository")
    identity = {"event": event, "ref": ref, "commit": sha}
    if event == "push":
        check(ref == "refs/heads/" + BRANCH and payload.get("ref") == ref,
              "Unexpected verification branch")
        check(payload.get("after") == sha and payload.get("deleted") is False,
              "Deleted or stale verification ref")
        return identity

    if event == "pull_request":
        pr = payload.get("pull_request", {})
        number = payload.get("number")
        check(type(number) is int and number > 0 and ref == f"refs/pull/{number}/merge",
              "Expected the pull request test merge")
        check(payload.get("action") in ("opened", "synchronize", "reopened", "ready_for_review", "edited"),
              "Unexpected pull request activity")
        base = pr.get("base", {})
        check(base.get("ref") == "main" and str(base.get("repo", {}).get("id")) == REPOSITORY_ID,
              "Pull request targets another repository or branch")
        head = pr.get("head", {}).get("sha", "")
        base_sha = base.get("sha", "")
        check(re.fullmatch("[0-9a-f]{40}", head) and head not in ("0" * 40, sha),
              "A branch head cannot stand in for the merge SHA")
        identity["head"] = head
    elif event == "merge_group":
        group = payload.get("merge_group", {})
        check(payload.get("action") == "checks_requested" and
              group.get("base_ref") == "refs/heads/main", "Unexpected merge queue destination")
        check(ref.startswith("refs/heads/gh-readonly-queue/main/") and
              ref == group.get("head_ref") and sha == group.get("head_sha"),
              "Mismatched merge group")
        base_sha = group.get("base_sha", "")
    else:
        raise ValueError("Unsupported verification event")

    check(re.fullmatch("[0-9a-f]{40}", base_sha) and base_sha not in ("0" * 40, sha),
          "Missing or invalid main revision")
    return {**identity, "base": base_sha, "target": "refs/heads/main"}


def workflow_context(sha):
    payload = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    return event_identity(os.environ["GITHUB_EVENT_NAME"], os.environ["GITHUB_REF"], sha, payload)


def current_commit():
    sha = os.environ["GITHUB_SHA"]
    check(os.environ["GITHUB_REPOSITORY_ID"] == REPOSITORY_ID, "Unexpected GitHub repository ID")
    check(os.getenv("GITHUB_ACTIONS") == "true", "Expected a GitHub Actions runner")
    check(os.environ["GITHUB_REPOSITORY"].split("/")[-1].lower() == PROJECT.lower(),
          "Unexpected repository name")
    context = workflow_context(sha)
    actual = subprocess.check_output(["git", "rev-parse", "--verify", "HEAD"], cwd=ROOT, text=True).strip()
    check(sha == actual, "Runner checked out a different commit")
    if context["event"] == "pull_request":
        parents = subprocess.check_output(["git", "show", "-s", "--format=%P", "HEAD"],
                                          cwd=ROOT, text=True).strip().split()
        check(parents == [context["base"], context["head"]], "Merge parents differ from the pull request")
    elif context["event"] == "merge_group":
        subprocess.run(["git", "merge-base", "--is-ancestor", context["base"], sha], cwd=ROOT, check=True)
    return sha


def tracked_clean():
    return not subprocess.check_output(["git", "status", "--porcelain", "--untracked-files=no"], cwd=ROOT).strip()


def file_sha(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for data in iter(lambda: stream.read(1024 * 512), b""):
            value.update(data)
    return value.hexdigest()


def select_macos_sdk():
    """The macOS 15 hosted images default to Xcode 16, which lacks the Glass headers."""
    developer = Path("/Applications/Xcode_26.3.app/Contents/Developer")
    env = {**os.environ, "DEVELOPER_DIR": str(developer)}
    env.pop("SDKROOT", None)

    def xcrun(option):
        return subprocess.check_output(["/usr/bin/xcrun", "--sdk", "macosx", option],
                                       env=env, text=True, timeout=30).strip()

    version = xcrun("--show-sdk-version")
    check(re.fullmatch(r"26\.\d+(?:\.\d+)?", version), "Expected a macOS 26 SDK for NSGlassEffectView")
    sdk = Path(xcrun("--show-sdk-path"))
    check(sdk.is_absolute() and sdk.resolve().is_relative_to(developer.resolve()) and sdk.is_dir(),
          "The selected SDK belongs to a different Xcode installation")
    os.environ.update(DEVELOPER_DIR=str(developer), SDKROOT=str(sdk))
    print("Xcode 26.3, macOS SDK", version, flush=True)


def linux_sandbox_inventory():
    """Only collect runner capability flags. Never run helpers or change any permissions."""
    import stat
    inventory = {}
    for name, path in (
        ("electron", ROOT / "node_modules/electron/dist/chrome-sandbox"),
        ("chrome", Path("/opt/google/chrome/chrome-sandbox")),
        ("chromium", Path("/usr/lib/chromium/chrome-sandbox")),
    ):
        try:
            info = path.lstat()
        except FileNotFoundError:
            inventory[name] = "absent"
        except OSError:
            inventory[name] = "unknown"
        else:
            inventory[name] = {"regular": stat.S_ISREG(info.st_mode),
                               "root_owned": info.st_uid == info.st_gid == 0,
                               "mode_4755": stat.S_IMODE(info.st_mode) == 0o4755}
    for name in ("apparmor_restrict_unprivileged_userns", "unprivileged_userns_clone"):
        try:
            value = (Path("/proc/sys/kernel") / name).read_text(encoding="ascii").strip()
            inventory[name] = value if value in ("0", "1") else "unknown"
        except OSError:
            inventory[name] = "unavailable"
    print("Linux sandbox inventory", json.dumps(inventory, sort_keys=True), flush=True)


def labels():
    units = ["plugin_" + item.replace("-", "_") for item in COMPONENTS]
    candidates = ["dev", "release", "latest"]
    candidates += [p + "_" + mode for p in units for mode in ("dev", "release", "latest")]
    return candidates, ["//:" + tag + "_test" for tag in units]


def validate_receipts(items, sha, attempt):
    trigger = workflow_context(sha)
    expected, _ = labels()
    seen = set()
    for record in items:
        axis = record["platform"]
        check(axis in MATRIX and axis not in seen, "Unknown or duplicate host")
        check(record["commit"] == sha and record["attempt"] == attempt, "Mixed commits or attempts")
        check(record["runner"] == MATRIX[axis][0], "Mismatched runner label")
        check(record["repository_id"] == REPOSITORY_ID, "Receipt from a different repository")
        check(record.get("trigger") == trigger, "Receipt from another event or ref")
        check(record["repository"] == os.environ["GITHUB_REPOSITORY"] and
              record["run_id"] == os.environ["GITHUB_RUN_ID"], "Receipt from another run")
        check(re.fullmatch("[0-9a-f]{64}", record["inputs"]), "Missing input fingerprint")
        check(record["clean"] is True, "Runner changed tracked files")
        check(set(record["steps"]) == set(STEPS), "A job or test stage is absent")
        check(all(status == "success" for status in record["steps"].values()), "Native checks incomplete")
        check(set(record["archives"]) == set(expected), "Missing artifact evidence")
        check(all(re.fullmatch("[0-9a-f]{64}", v) for v in record["archives"].values()),
              "Invalid archive digest")
        seen.add(axis)
    check(seen == set(MATRIX), "Expected all six native OS and CPU receipts")


def aggregate():
    sha = current_commit()
    folder = Path(os.environ["CI_RECEIPTS"])
    data = [json.loads(path.read_text(encoding="utf-8")) for path in sorted(folder.glob("*/receipt.json"))]
    paths = sorted(folder.glob("*/receipt.json"))
    check(len(paths) == len(MATRIX), "Wrong number of native receipts")
    for path in paths:
        record = json.loads(path.read_text(encoding="utf-8"))
        expected = f"native-{sha}-{os.environ['GITHUB_RUN_ATTEMPT']}-{record['platform']}"
        check(path.parent.name == expected, "Runner artifact and receipt differ")
        counters = path.with_name("coverage.json")
        check(counters.is_file() and not counters.is_symlink(), "Missing coverage evidence")
        check(file_sha(counters) == record.get("coverage_sha256"), "Coverage digest mismatch")
        node = json.loads(counters.read_text(encoding="utf-8"))["summary"]
        check(node["os"] + "-" + node["arch"] == MATRIX[record["platform"]][1],
              "Coverage report from a different OS or CPU")
    print("Native reports:", [(d["platform"], d["steps"]) for d in data])
    errors = []
    if data:
        target = ROOT / "dist/coverage/matrix"
        target.mkdir(parents=True, exist_ok=True)
        for file in folder.glob("*/coverage.json"):
            entry = json.loads(file.read_text(encoding="utf-8"))
            native = entry["summary"]["os"] + "-" + entry["summary"]["arch"]
            check(native in [pair[1] for pair in MATRIX.values()], "Unknown Node architecture")
            dest = target / (native + ".json")
            check(not dest.exists(), "Duplicate coverage report")
            shutil.copyfile(file, dest)
        if subprocess.run(["node", "ide_build/unit-coverage.cjs", "matrix"], cwd=ROOT).returncode:
            errors.append("JavaScript coverage is incomplete")
    try:
        validate_receipts(data, sha, os.environ["GITHUB_RUN_ATTEMPT"])
    except (KeyError, TypeError, ValueError) as exc:
        errors.append(str(exc))
    if os.environ.get("MATRIX_RESULT") != "success":
        errors.append("At least one matrix job did not pass")
    check(not errors, " / ".join(errors))
    print("All native verification jobs passed for", sha)


def run():
    sha = current_commit()
    axis = os.environ["CI_PLATFORM"]
    os_name = {"Darwin": "macos", "Linux": "linux", "Windows": "windows"}[platform.system()]
    # Use the same independent host identification in the job and in each
    # disposable Bazel action. No matrix label is used as an architecture fallback.
    sys.path.insert(0, str(PORTABLE / "ide_build"))
    from evidence import host
    check(axis == host(), "Native machine differs from matrix entry")
    check(os.getenv("RUNNER_ARCH", "").lower() == MATRIX[axis][1].split("-")[-1], "Runner architecture mismatch")
    check(tracked_clean(), "Source changed during dependency setup")
    directory = Path(os.environ["CI_RECEIPTS"])
    directory.mkdir(parents=True, exist_ok=True)
    results = {"commit": sha, "attempt": os.environ["GITHUB_RUN_ATTEMPT"], "platform": axis,
               "repository_id": REPOSITORY_ID,
               "repository": os.environ["GITHUB_REPOSITORY"], "run_id": os.environ["GITHUB_RUN_ID"],
               "trigger": workflow_context(sha),
               "runner": os.environ["CI_RUNNER"], "steps": {}, "archives": {}, "clean": False}
    report = directory / "receipt.json"
    bazel = shutil.which("bazel") or shutil.which("bazelisk")
    check(bazel and MATRIX[axis][0] == results["runner"], "Runner or Bazel missing")
    flags = ["--config=" + axis, "--keep_going", "--color=no", "--curses=no"]
    candidates, component_tests = labels()

    def step(name, function):
        check(name in STEPS and name not in results["steps"], "Unexpected check")
        print("Starting native stage", name, flush=True)
        results["steps"][name] = "incomplete"
        try:
            function()
            results["steps"][name] = "success"
        except (OSError, KeyError, TypeError, ValueError, subprocess.CalledProcessError) as failure:
            print("::error::" + name + " failed: " + str(failure)[:450])
            results["steps"][name] = "failure"
        finally:
            report.write_text(json.dumps(results, indent=2), encoding="utf-8")

    def bazel_check(command, *targets):
        subprocess.run([bazel, command, *flags, *targets], cwd=PORTABLE, check=True)

    def inspect():
        import zipfile
        output = Path(subprocess.check_output([bazel, "info", "--config=" + axis, "bazel-bin"],
                                              cwd=PORTABLE, text=True).strip().splitlines()[-1])
        fingerprints = set()
        for key in candidates:
            file = output / (key + "_archive.zip")
            with zipfile.ZipFile(file) as archive:
                record = json.loads(archive.read("candidate.json"))
                component = next((name for name in COMPONENTS if key.startswith(
                    "plugin_" + name.replace("-", "_") + "_") and
                    key.rsplit("_", 1)[0] == "plugin_" + name.replace("-", "_")), "product")
                check(record["component"] == component, "Incorrect component")
                check(record["platform"] == axis and record["variant"] == key.rsplit("_", 1)[-1],
                      "Incorrect archive variant")
                check(record["publication"] == "disabled" and archive.testzip() is None, "Invalid candidate")
                fingerprints.add(record["input_sha256"])
            results["archives"][key] = file_sha(file)
        check(len(fingerprints) == 1, "Candidate inputs changed during build")
        results["inputs"] = fingerprints.pop()

    def component_matrix():
        check(component_tests, "No component tests")
        bazel_check("test", *component_tests)

    def native_coverage():
        if os_name == "linux":
            linux_sandbox_inventory()
        proc = subprocess.run(["node", "ide_build/unit-coverage.cjs"], cwd=ROOT, text=True,
                              stdout=subprocess.PIPE, check=False)
        lines = [s for s in proc.stdout.splitlines() if s.startswith('{"node"')]
        check(len(lines) == 1, "Missing Node report")
        summary = json.loads(lines[0])
        check(summary["os"] + "-" + summary["arch"] == MATRIX[axis][1], "Foreign Node runtime")
        local = (ROOT / summary["report"]).resolve()
        check(local.is_relative_to((ROOT / "dist/coverage").resolve()), "Unexpected report location")
        shutil.copyfile(local, directory / "coverage.json")
        results["coverage_sha256"] = file_sha(directory / "coverage.json")
        print("Node counters:", summary["totals"])
        check(summary["passed"] and summary["countersComplete"] and proc.returncode in (0, 2),
              "Uncovered application code")
        check(proc.returncode == (0 if summary["complete"] else 2), "Incorrect local coverage verdict")
        # A platform-only skip is resolved exclusively by the six-host aggregate.

    step("contract", lambda: bazel_check("test", "//:build_contract"))
    def build_all():
        if os_name == "macos":
            select_macos_sdk()
        bazel_check("build", *["//:" + name + "_archive" for name in candidates])

    step("build", build_all)
    step("inspect", inspect)
    step("tests", lambda: bazel_check("test", "//:project_tests"))
    if component_tests:
        step("components", component_matrix)
    step("native-coverage", native_coverage)
    cmd = ["node", "scripts/start.js", "scripts/smoke.js"]
    if os_name == "linux":
        cmd = ["xvfb-run", "-a", *cmd]
    step("electron-smoke", lambda: subprocess.run(cmd, cwd=ROOT, check=True))
    def release_readiness():
        # Reopen the release candidate after smoke tests and verify every member
        # against the hashes recorded by the portable build for this exact input.
        from evidence import inspect as inspect_archive
        check("inputs" in results and "release" in results["archives"], "No verified release archive")
        output = Path(subprocess.check_output([bazel, "info", "--config=" + axis, "bazel-bin"],
                                              cwd=PORTABLE, text=True).strip().splitlines()[-1])
        receipt = inspect_archive(output / "release_archive.zip", "OpenSky", "release", "product",
                                  results["inputs"])
        check(receipt["sha256"] == results["archives"]["release"], "Release archive changed during tests")
        subprocess.run(["node", "node_modules/prettier/bin/prettier.cjs", "--check", "app", "test",
                        "scripts", "package.json", "ide_build/unit-coverage.cjs"], cwd=ROOT, check=True)

    step("release-check", release_readiness)
    results["clean"] = tracked_clean() and current_commit() == sha
    report.write_text(json.dumps(results, indent=2), encoding="utf-8")
    check(results["clean"] and set(results["steps"]) == set(STEPS) and
          all(value == "success" for value in results["steps"].values()),
          "At least one release prerequisite failed")


if __name__ == "__main__":
    if sys.argv[1:] == ["aggregate"]:
        aggregate()
    elif sys.argv[1:] == ["run"]:
        run()
    else:
        raise SystemExit("Expected run or aggregate")
