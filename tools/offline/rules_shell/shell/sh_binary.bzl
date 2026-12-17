"""Run a single shell source with the host interpreter, as used by Bazel's test helpers."""

def _binary(ctx):
    if len(ctx.files.srcs) != 1:
        fail("Expected one shell script")
    out = ctx.actions.declare_file(ctx.label.name)
    ctx.actions.symlink(output = out, target_file = ctx.files.srcs[0], is_executable = True)
    return [DefaultInfo(
        executable = out,
        runfiles = ctx.runfiles(files = ctx.files.srcs + ctx.files.data),
    )]

sh_binary = rule(
    implementation = _binary,
    executable = True,
    attrs = {
        "srcs": attr.label_list(allow_files = [".sh"]),
        "data": attr.label_list(allow_files = True),
    },
)
