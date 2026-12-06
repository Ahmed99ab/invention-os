#!/usr/bin/env bash
# The compute lab on a plain Linux VM with sudo (CircleCI's machine executor; usable by any provider with the same
# shape). Same steps and the same sandbox as .github/workflows/compute-lab.yml: pinned Python env in /opt/venv,
# benchmark data prepared outside the sandbox, engine-written code run as user sbx with no network, no secrets and
# no labels. Needs ENGINE_URL and ENGINE_TOKEN (a short-lived ticket from the engine), and CF_ACCESS_CLIENT_ID/SECRET
# when Cloudflare Access protects the engine. Usage: lab-run.sh setup | prepare | sandbox | run
set -euo pipefail
WS=${WS:-$PWD}; MODELS=${MODELS:-$HOME/models}; ME=$(id -un)
case "${1:?setup|prepare|sandbox|run}" in
setup)
  # Python 3.11 like the GitHub runner, from uv's pinned standalone builds (the VM image ships another version).
  python3 -m pip install -q --user 'uv==0.9.5'
  sudo mkdir -p /opt/venv && sudo chown "$ME" /opt/venv
  ~/.local/bin/uv venv -q --python 3.11 --seed /opt/venv
  /opt/venv/bin/pip install -q -r lab/compute/requirements.txt
  /opt/venv/bin/pip freeze > /tmp/pip-freeze.txt ;;
prepare)
  for d in lab/benchmarks/*/; do id=$(basename "$d"); echo "== $id"; bash "$d/setup.sh" "$WS/bench/$id" "$MODELS" /opt/venv/bin/python; done ;;
sandbox)
  id sbx >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin sbx
  sudo mkdir -p /models /srv/sbx/in /srv/sbx/work && sudo chown -R "$ME" /srv/sbx && chmod 755 /srv/sbx /srv/sbx/in /srv/sbx/work
  mkdir -p "$MODELS"; sudo cp -r "$MODELS/." /models/ && sudo chmod -R a+rX /models /opt/venv
  # The workspace must be traversable for sbx to reach /srv/sbx only; data and evidence stay owner-only.
  mkdir -p evidence && chmod 700 evidence bench && cp /tmp/pip-freeze.txt evidence/
  sb() { sudo unshare --net -- sudo -u sbx env -i PATH=/opt/venv/bin:/usr/bin:/bin HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 "$@"; }
  { echo "Sandbox self-test $(date -u +%FT%TZ) on ${PROVIDER:-vm}"
    sb python -c "import urllib.request;urllib.request.urlopen('https://example.com',timeout=5)" >/dev/null 2>&1 && echo "FAIL: network reachable" || echo "ok: no network"
    for m in bench/*/manifest.json; do sb cat "$WS/$m" >/dev/null 2>&1 && echo "FAIL: $m readable" || echo "ok: $m (labels, optima) not readable"; done
    sb sh -c 'env | grep -ci token' | grep -q '^0$' && echo "ok: no tokens in environment" || echo "FAIL: token in environment"
    sb sh -c 'env | grep -ci circle' | grep -q '^0$' && echo "ok: no provider variables in environment" || echo "FAIL: provider variable in environment"
    for j in lab/benchmarks/*/benchmark.json; do c=$(jq -r '.sandbox_check // empty' "$j"); [ -n "$c" ] || continue
      echo "$(jq -r .id "$j"):"; sb sh -c "$c" 2>&1 | tail -1 | sed 's/^/  /'; done
  } | tee evidence/sandbox-selftest.txt
  ! grep -q FAIL evidence/sandbox-selftest.txt
  ! grep -qE "Error|Traceback" evidence/sandbox-selftest.txt ;;
run)
  : "${ENGINE_TOKEN:?no engine ticket: this pipeline only runs when the engine starts it}"
  set +e; cd lab/compute && DATA_ROOT=$WS/bench EVIDENCE_DIR=$WS/evidence SANDBOX_PY=/opt/venv/bin/python PLAN="${PLAN:-1}" ONLY_BENCHMARK="${ONLY_BENCHMARK:-}" \
    /opt/venv/bin/python orchestrate.py 2>&1 | tee "$WS/evidence/orchestrator.log"; s=${PIPESTATUS[0]}; exit $s ;;
esac
