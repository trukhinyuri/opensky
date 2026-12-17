"""Resolve the native desktop without downloading a toolchain."""

def _detect(ctx):
    os = {"mac os x": "macos", "linux": "linux"}.get(ctx.os.name, "windows")
    arch = {"aarch64": "arm64", "amd64": "x86_64"}.get(ctx.os.arch, ctx.os.arch)
    ctx.file("BUILD.bazel", 'exports_files(["constraints.bzl"])\n')
    ctx.file("constraints.bzl", 'HOST_CONSTRAINTS = ["@platforms//os:%s", "@platforms//cpu:%s"]\n' % (os, arch))

detect_host = repository_rule(implementation = _detect, local = True)
