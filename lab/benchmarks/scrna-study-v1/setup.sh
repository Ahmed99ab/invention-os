#!/usr/bin/env bash
# Template plug-in setup (runner, with network, outside the sandbox). Usage: setup.sh DATA_DIR MODELS_DIR PYTHON
# The template has no data of its own: each engine-designed study is prepared by the orchestrator (prepare.py with
# the study's spec) when an experiment needs it. Here only the shared prior-knowledge tables are fetched.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
[ -f "$2/decoupler/progeny_human.csv" ] || "$3" "$here/resources.py" "$2/decoupler"
