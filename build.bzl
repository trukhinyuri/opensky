"""Offline rules for the local Electron runtime, app and functional tests."""

def _runtime_impl(ctx):
    lock = json.decode(ctx.read(ctx.attr.lock))
    version = lock["packages"]["node_modules/electron"]["version"]
    platform = {"mac os x": "darwin", "linux": "linux"}.get(ctx.os.name, "win32")
    arch = {"aarch64": "arm64", "x86_64": "x64"}.get(ctx.os.arch, ctx.os.arch)
    name = "electron-v%s-%s-%s.zip" % (version, platform, arch)
    override = ctx.getenv("OPENSKY_ELECTRON_ZIP")
    home = ctx.getenv("HOME")
    cache = "/Library/Caches/electron" if platform == "darwin" else "/.cache/electron"
    root = ctx.getenv("ELECTRON_CACHE") or (home + cache)
    candidates = [ctx.path(override)] if override else []
    if not override and ctx.path(root).exists:
        candidates += [entry.get_child(name) for entry in ctx.path(root).readdir() if entry.is_dir]
    for candidate in candidates:
        if candidate.exists and not candidate.is_dir:
            ctx.symlink(candidate, "runtime.zip")
            ctx.file("BUILD.bazel", 'exports_files(["runtime.zip"])\n')
            return
    fail("Set OPENSKY_ELECTRON_ZIP to the verified local archive for " + name)

electron_runtime = repository_rule(
    implementation = _runtime_impl,
    attrs = {"lock": attr.label(default = "//:package-lock.json")},
    local = True,
)

def _launcher_impl(ctx):
    out = ctx.actions.declare_file(ctx.label.name)
    script = ctx.file.script
    extra = " ".join(['"$root/%s"' % f.short_path for f in ctx.files.args_files])
    ctx.actions.write(
        output = out,
        is_executable = True,
        content = """#!/bin/bash
set -euo pipefail
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
root="${RUNFILES_DIR:-$0.runfiles}/%s"
cd "$root"
exec /bin/bash "$root/%s" %s "$@"
""" % (ctx.workspace_name, script.short_path, extra),
    )
    files = [script] + ctx.files.data + ctx.files.args_files
    return [DefaultInfo(executable = out, runfiles = ctx.runfiles(files = files))]

_attrs = {
    "script": attr.label(allow_single_file = True, mandatory = True),
    "args_files": attr.label_list(allow_files = True),
    "data": attr.label_list(allow_files = True),
}

desktop = rule(implementation = _launcher_impl, attrs = _attrs, executable = True)
# These are local Node / Electron tools. The default test execution group
# would resolve unrelated Java, Python and C++ toolchains in offline builds.
desktop_test = rule(
    implementation = _launcher_impl,
    attrs = _attrs,
    test = True,
    exec_groups = {"test": exec_group()},
)
