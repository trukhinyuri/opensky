"""Local, native multi-platform builds. Host SDK outputs never enter a shared cache."""


load("@rules_python//python:defs.bzl", "py_binary", "py_library", "py_test")

_PLATFORMS = {
    "macos": ["x86_64", "aarch64"],
    "linux": ["x86_64", "aarch64", "x86_32", "arm", "armv6", "armv7", "ppc64le", "ppc", "riscv64", "s390x", "loongarch64", "mips32", "mips64", "sparc64", "riscv32"],
    "windows": ["x86_64", "aarch64", "x86_32", "arm"],
}

_CODE = [
    "ide_build/driver.py",
    "ide_build/evidence.py",
    "ide_build/product.py",
]

def _source_index(ctx):
    inputs = {}
    for source in ctx.files.srcs:
        short = source.short_path
        if not source.is_source:
            fail("Generated input not permitted: " + short)
        if short.startswith("../"):
            if not ctx.attr.parent_inputs:
                fail("External input: " + short)
            runfile = short[3:]
            relative = runfile.split("/", 1)[1]
        else:
            relative = short
            runfile = ctx.workspace_name + "/" + short
        if relative in inputs or relative.startswith("/") or ".." in relative.split("/"):
            fail("Ambiguous input: " + relative)
        inputs[relative] = [source.path, runfile]
    if not inputs:
        fail("No source inputs")
    out = ctx.actions.declare_file(ctx.label.name + ".json")
    ctx.actions.write(out, json.encode([[name] + inputs[name] for name in sorted(inputs)]))
    return [DefaultInfo(files = depset([out]))]

_index = rule(
    implementation = _source_index,
    attrs = {"srcs": attr.label_list(allow_files = True), "parent_inputs": attr.bool(default = False)},
)

def _candidate_impl(ctx):
    archive = ctx.actions.declare_file(ctx.label.name + ".zip")
    ctx.actions.run(
        executable = ctx.attr.builder[DefaultInfo].files_to_run,
        arguments = [
            "build",
            ctx.file.index.path,
            ctx.attr.variant,
            ctx.attr.component,
            ctx.attr.target_host,
            archive.path,
        ],
        inputs = depset(ctx.files.srcs + [ctx.file.index]),
        outputs = [archive],
        use_default_shell_env = True,
        execution_requirements = {"local": "1", "no-remote": "1", "no-cache": "1"},
        mnemonic = "LocalCandidate",
        progress_message = "Building %{label} in a disposable copy",
    )
    return [DefaultInfo(files = depset([archive]))]

_candidate = rule(
    implementation = _candidate_impl,
    attrs = {
        "srcs": attr.label_list(allow_files = True),
        "index": attr.label(allow_single_file = True),
        "variant": attr.string(values = ["dev", "release", "latest"]),
        "component": attr.string(),
        "target_host": attr.string(),
        "builder": attr.label(cfg = "exec", executable = True, mandatory = True),
    },
)

def _platforms():
    matches = {"//conditions:default": "native"}
    for system, architectures in _PLATFORMS.items():
        for cpu in architectures:
            suffix = system + "_" + cpu
            constraints = ["@platforms//os:" + system, "@platforms//cpu:" + cpu]
            native.platform(name = "host_" + suffix, constraint_values = constraints)
            native.config_setting(name = "is_" + suffix, constraint_values = constraints)
            matches[":is_" + suffix] = system + "-" + cpu
    return select(matches)

def _check(name, check, host, component = "product", artifact = None, manual = False):
    py_test(
        name = name,
        main_module = "driver",
        legacy_create_init = 0,
        deps = [":candidate_driver"],
        # The contract and builder must coexist in one analysis graph.
        data = [":product_sources", ":source_index"] + (
            [":candidate_builder"] if check == "contract" else []
        ) + ([artifact] if artifact else []),
        args = [
            check,
            "$(rlocationpath :source_index)",
            component,
        ] + host + (["$(rlocationpath %s)" % artifact] if artifact else []),
        size = "large",
        timeout = "eternal",
        tags = ["local", "no-cache", "no-remote", "exclusive"] + (["manual"] if manual else []),
    )

def _build(name, variant, component, host):
    output = name + "_archive"
    _candidate(
        name = output,
        srcs = [":product_sources"],
        index = ":source_index",
        variant = variant,
        component = component,
        target_host = host,
        builder = ":candidate_builder",
        tags = ["manual", "local"],
    )
    py_binary(
        name = name,
        main_module = "driver",
        legacy_create_init = 0,
        deps = [":candidate_driver"],
        data = [":" + output],
        args = ["inspect", "$(rlocationpath :%s)" % output, variant, component],
        tags = ["manual", "local"],
    )

def product_targets(inputs, components, parent_inputs = False):
    """Build artifacts, check a candidate, and expose each component separately."""
    # Compile the Python modules once per configuration. Every binary and
    # test shares their owner, even when Bazel analyzes many targets together.
    py_library(
        name = "candidate_driver",
        srcs = _CODE,
        imports = ["ide_build"],
        deps = ["@rules_python//python/runfiles"],
        visibility = ["//visibility:private"],
    )
    host = _platforms()
    host_arg = select({
        ":is_" + system + "_" + cpu: [system + "-" + cpu]
        for system, cpus in _PLATFORMS.items()
        for cpu in cpus
    } | {"//conditions:default": ["native"]})
    native.filegroup(name = "product_sources", srcs = inputs)
    _index(name = "source_index", srcs = [":product_sources"], parent_inputs = parent_inputs)
    py_binary(
        name = "candidate_builder",
        main_module = "driver",
        legacy_create_init = 0,
        deps = [":candidate_driver"],
        tags = ["manual"],
    )
    for variant in ["dev", "release", "latest"]:
        _build(variant, variant, "product", host)
    _check("project_tests", "tests", host_arg)
    _check("coverage", "coverage", host_arg, manual = True)
    _check("build_contract", "contract", host_arg)
    _check("release_check", "release_check", host_arg, artifact = ":release_archive", manual = True)
    checks = [":project_tests", ":build_contract"]
    for component in components:
        suffix = component.replace("-", "_")
        prefix = "plugin_" + suffix
        for variant in ["dev", "release", "latest"]:
            _build(prefix + "_" + variant, variant, component, host)
        _check(prefix + "_test", "component", host_arg, component, ":" + prefix + "_release_archive")
        checks.append(":" + prefix + "_test")
    native.test_suite(name = "check_all", tests = checks)
