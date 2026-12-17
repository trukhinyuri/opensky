#!/bin/bash
set -euo pipefail
archive="$1"
shift
base="${BUILD_WORKSPACE_DIRECTORY:-${TMPDIR:-/tmp}}/dist"
mkdir -p "$base"
work=$(mktemp -d "$base/opensky-run.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
/usr/bin/ditto -xk "$archive" "$work"
bundle="$work/Opensky.app"
/usr/bin/codesign --verify --deep --strict "$bundle"
unset ELECTRON_RUN_AS_NODE
"$bundle/Contents/MacOS/Opensky" "$@"
