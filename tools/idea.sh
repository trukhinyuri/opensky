#!/bin/bashиOpenDи
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
log=(--color=no --curses=no --noshow_progress)
case "${1:-build}" in
  run) exec bazel run "${log[@]}" //:opensky ;;
  build) exec bazel build "${log[@]}" //:opensky ;;
  test) exec bazel test "${log[@]}" //... --nocache_test_results ;;
  release) bazel test "${log[@]}" -c opt //... --nocache_test_results
           bazel build "${log[@]}" -c opt //:release
           archive=bazel-bin/Opensky-mac.zip
           digest=$(/usr/bin/shasum -a 256 "$archive" | /usr/bin/cut -d' ' -f1)
           version=$(node -p 'require("./package.json").version')
           mkdir -p dist/releases
           target="dist/releases/Opensky-$version-mac-$(uname -m)-${digest:0:12}.zip"
           if [[ ! -e "$target" ]]; then cp "$archive" "$target"; fi
           cmp "$archive" "$target"
           printf '%s  %s\n' "$digest" "$target"
           ;;
  *) echo "Expected run, build, test, or release" >&2; exit 2 ;;
esac
