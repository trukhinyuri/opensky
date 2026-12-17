"""Expose only product inputs to the independent platform build."""

def _inputs(ctx):
    root = ctx.workspace_root.get_child("../../..")
    for name in ["app", "assets", "packaging", "native", "test", "scripts", "demo",
                 "docs", "node_modules", "LICENSE", "package.json", "package-lock.json",
                 "README.md", "CONTRIBUTING.md", "SECURITY.md"]:
        src = root.get_child(name)
        ctx.watch(src)
        if src.exists:
            ctx.symlink(src, name)
    coverage = root.get_child("ide_build/unit-coverage.cjs")
    ctx.watch(coverage)
    ctx.symlink(coverage, "ide_build/unit-coverage.cjs")
    for name in ["ide_build/native_ci.py", "ide_build/receipt_test.py"]:
        src = root.get_child(name)
        ctx.watch(src)
        ctx.symlink(src, name)
    ctx.file("BUILD.bazel", """
exports_files(["ide_build/native_ci.py", "ide_build/receipt_test.py"])
filegroup(
    name = "inputs",
    srcs = ["ide_build/unit-coverage.cjs"] + glob(
        ["app/**", "assets/**", "packaging/**", "native/**", "scripts/**",
         "test/**", "docs/**", "demo/**", "node_modules/**", "LICENSE",
         "package.json", "package-lock.json", "*.md"],
        exclude = [
            "**/.env", "**/.env.*", "**/.DS_Store", "**/.git/**", "out/**",
            "**/.npmrc", "**/*.pfx", "**/*.p12", "**/*.key", "**/.cache/**",
            "node_modules/.bin/**", "node_modules/electron/dist/**",
        ],
        allow_empty = True,
    ),
    visibility = ["//visibility:public"],
)
""")

desktop_inputs = repository_rule(implementation = _inputs, local = True)
