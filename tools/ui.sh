#!/bin/bash
set -euo pipefail
runtime="$1"
glass="$2"
work=$(mktemp -d "${TEST_TMPDIR:-${TMPDIR:-/tmp}}/opensky-ui.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
node tools/runtime.js "$runtime"
/usr/bin/ditto -xk "$runtime" "$work"
cp "$glass" "$work/OpenSkyGlass.dylib"
export CI=true OPENSKY_BUILD_DIR="$work"
unset ELECTRON_RUN_AS_NODE
"$work/Electron.app/Contents/MacOS/Electron" scripts/smoke.js
