#!/usr/bin/env bash
# Plug-in setup (runs on the runner, with network, outside the sandbox). Idempotent. Usage: setup.sh DATA_DIR MODELS_DIR PYTHON
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[ -f "$1/manifest.json" ] || "$3" "$here/prepare.py" "$1"
