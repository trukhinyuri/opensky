#!/bin/bash
set -euo pipefail
exec node tools/check-bundle.js "$1"
