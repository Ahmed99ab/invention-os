#!/usr/bin/env bash
# Plug-in setup (runs on the runner, with network, outside the sandbox). Idempotent. Usage: setup.sh DATA_DIR MODELS_DIR PYTHON
# Downloads two independent public keloid scRNA-seq cohorts from GEO and the decoupler prior-knowledge resources.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[ -f "$1/manifest.json" ] || "$3" "$here/prepare.py" "$1"
[ -f "$2/decoupler/progeny_human.csv" ] || "$3" "$here/resources.py" "$2/decoupler"
