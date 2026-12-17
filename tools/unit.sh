#!/bin/bash
set -euo pipefail
# Include fixture analysis, never the scripts that collect timings.
exec node --test test/*.test.js
