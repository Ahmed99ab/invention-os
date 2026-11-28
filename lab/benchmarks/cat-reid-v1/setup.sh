#!/usr/bin/env bash
# Plug-in setup (runs on the runner, with network, outside the sandbox). Idempotent: skips what a cache restored.
# Usage: setup.sh DATA_DIR MODELS_DIR PYTHON
set -euo pipefail
data="$1"; models="$2"; py="$3"; here="$(cd "$(dirname "$0")" && pwd)"
if [ ! -f "$data/manifest.json" ]; then
  sudo mkdir -p /mnt/kh && sudo chown "$(id -u)" /mnt/kh
  "$py" -m pip install -q kagglehub==0.3.4
  src=$(KAGGLEHUB_CACHE=/mnt/kh "$py" -c "import kagglehub;print(kagglehub.dataset_download('timost1234/cat-individuals'))" | tail -1)
  "$py" "$here/prepare.py" "$src" "$data"
  sudo rm -rf /mnt/kh
fi
"$py" - "$models" <<'PY'
import os, sys
from huggingface_hub import snapshot_download
for repo, name in [("facebook/dinov2-small", "dinov2-small"), ("facebook/dinov2-base", "dinov2-base"), ("openai/clip-vit-base-patch32", "clip-vit-base-patch32")]:
    d = os.path.join(sys.argv[1], name)
    # Weights are model.safetensors or, for repos without one (CLIP B/32), pytorch_model.bin.
    if not any(os.path.exists(os.path.join(d, w)) for w in ("model.safetensors", "pytorch_model.bin")):
        snapshot_download(repo, local_dir=d, allow_patterns=["*.json", "*.safetensors", "*.txt", "merges.txt", "vocab.json"])
        if not os.path.exists(os.path.join(d, "model.safetensors")):
            snapshot_download(repo, local_dir=d, allow_patterns=["pytorch_model.bin"])
    print(name, sorted(os.listdir(d)))
PY
