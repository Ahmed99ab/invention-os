"""cat-reid-v1 plug-in for the compute lab core (lab/compute/orchestrate.py).
stage(): copies a split's photos to a flat folder with random names (no identities) and returns the list file the
sandbox reads, plus the hidden truth (identities in list order), which never leaves the orchestrator's memory.
evaluate(): scores the sandbox's output (embeddings) against that truth with the trusted evaluator."""
import os, random, shutil
import numpy as np
from evaluate import evaluate as _evaluate

def stage(manifest, data_dir, split, in_dir, seed):
    items = list(manifest["splits"][split]["items"])
    d = os.path.join(in_dir, split); os.makedirs(d, exist_ok=True)
    rng = random.Random(f"stage:{split}:{seed}")
    names = [f"{rng.getrandbits(64):016x}.jpg" for _ in items]
    order = list(range(len(items))); rng.shuffle(order)
    paths = []
    for i in order:
        p = os.path.join(d, names[i]); shutil.copyfile(os.path.join(data_dir, items[i]["file"]), p); paths.append(p)
    lst = os.path.join(in_dir, f"{split}.txt"); open(lst, "w").write("\n".join(paths))
    return lst, [items[i] for i in order]

def evaluate(output_path, truth):
    E = np.load(output_path)
    if E.shape[0] != len(truth): raise ValueError(f"embeddings rows {E.shape[0]} != images {len(truth)}")
    m = _evaluate(E, truth)
    m["sample"] = f"{m['queries']} photos of {m['gallery']} cats"
    m["chance"] = m["chance_top1"]
    return m
