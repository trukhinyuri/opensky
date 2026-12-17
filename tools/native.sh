#!/bin/bash
set -euo pipefail
/usr/bin/xcrun --sdk macosx clang -fobjc-arc -Wall -Wextra -Werror -Oz \
  -mmacosx-version-min=13.0 -dynamiclib -framework AppKit -framework QuartzCore \
  -install_name @rpath/OpenSkyGlass.dylib native/Glass.m -o "$1"
