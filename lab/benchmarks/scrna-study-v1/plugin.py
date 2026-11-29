"""scrna-study-v1 plug-in (shared by every engine-designed single-cell study) for the compute lab core (lab/compute/orchestrate.py).
stage(): writes the split's cells (expression only, cells shuffled and renamed, no sample or label) to one
.h5ad file the sandbox reads; labels and samples stay in the orchestrator's memory.
evaluate(): scores the sandbox's per-cell scores against the hidden labels: cell-level AUROC (case vs control), the
same AUROC on per-sample mean scores, and a 95% interval from resampling whole samples within each group, because
cells of one person are not independent."""
import os, random
import numpy as np, anndata as ad
from scipy.stats import rankdata

def stage(manifest, data_dir, split, in_dir, seed):
    s = manifest["splits"][split]; a = ad.read_h5ad(os.path.join(data_dir, s["file"]))
    order = list(range(a.n_obs)); random.Random(f"stage:{split}:{seed}").shuffle(order)
    b = a[order].copy(); b.obs = b.obs[[]]; b.obs_names = [f"c{i}" for i in range(b.n_obs)]
    os.makedirs(in_dir, exist_ok=True); path = os.path.join(in_dir, f"{split}.h5ad"); b.write_h5ad(path)
    os.chmod(path, 0o644)
    y = np.asarray(s["labels"])[order]; smp = np.asarray(s["sample_of_cell"])[order]
    return path, {"y": y, "sample": smp}

def auroc(score, y):
    r = rankdata(score); n1 = int(y.sum()); n0 = len(y) - n1
    return float((r[y == 1].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))

def evaluate(output_path, truth, seed=7):
    s = np.load(output_path, allow_pickle=False).astype(float).ravel(); y, smp = truth["y"], truth["sample"]
    if s.shape[0] != len(y): raise ValueError(f"{s.shape[0]} scores for {len(y)} cells")
    if not np.all(np.isfinite(s)): raise ValueError("scores contain NaN or infinity")
    samples = sorted(set(smp)); lab = {k: int(y[smp == k][0]) for k in samples}
    mean = {k: float(s[smp == k].mean()) for k in samples}
    m = {"auroc": auroc(s, y), "sample_auroc": auroc(np.array([mean[k] for k in samples]), np.array([lab[k] for k in samples]))}
    pos = [k for k in samples if lab[k] == 1]; neg = [k for k in samples if lab[k] == 0]
    idx = {k: np.where(smp == k)[0] for k in samples}; rng = np.random.default_rng(seed); boot = []
    for _ in range(1000):
        pick = list(rng.choice(pos, len(pos))) + list(rng.choice(neg, len(neg)))
        ii = np.concatenate([idx[k] for k in pick]); boot.append(auroc(s[ii], y[ii]))
    m["ci95"] = {"auroc": [float(np.percentile(boot, 2.5)), float(np.percentile(boot, 97.5))]}
    m["per_sample_mean_score"] = {k: round(v, 5) for k, v in mean.items()}
    m["sample"] = f"{len(y)} cells from {len(pos)} case and {len(neg)} control samples"
    m["chance"] = 0.5
    return m
