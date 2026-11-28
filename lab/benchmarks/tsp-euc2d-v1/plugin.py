"""tsp-euc2d-v1 plug-in for the compute lab core.
stage(): writes the split's instances (coordinates only, with neutral names, in a seeded order) to one file the
sandbox reads; the optima are the hidden truth and stay in the orchestrator's memory.
evaluate(): checks that every returned tour visits every city exactly once, computes its TSPLIB EUC_2D length
(Euclidean distance rounded to the nearest integer), and measures the gap to the published optimum."""
import json, os, random
import numpy as np

def stage(manifest, data_dir, split, in_dir, seed):
    items = list(manifest["splits"][split]["items"])
    rng = random.Random(f"stage:{split}:{seed}"); rng.shuffle(items)
    os.makedirs(in_dir, exist_ok=True)
    inst = [json.load(open(os.path.join(data_dir, it["file"])))["points"] for it in items]
    path = os.path.join(in_dir, f"{split}.json"); json.dump({"instances": inst}, open(path, "w"))
    return path, [{"name": it["name"], "optimum": it["optimum"], "points": np.array(p)} for it, p in zip(items, inst)]

def tour_length(points, tour):
    t = np.asarray(tour, dtype=int); a = points[t]; b = points[np.roll(t, -1)]
    return int(np.sum(np.floor(np.sqrt(((a - b) ** 2).sum(axis=1)) + 0.5)))   # TSPLIB nint()

def evaluate(output_path, truth, seed=7):
    out = np.load(output_path, allow_pickle=False)
    if out.shape[0] != len(truth): raise ValueError(f"{out.shape[0]} results for {len(truth)} instances")
    gaps, secs = [], []
    for row, t in zip(out, truth):
        n = len(t["points"]); tour = row[:n].astype(int); secs.append(float(row[-1]))
        if sorted(tour.tolist()) != list(range(n)): raise ValueError(f"{t['name']}: the tour is not a permutation of all {n} cities")
        L = tour_length(t["points"], tour)
        if L < t["optimum"]: raise ValueError(f"{t['name']}: length {L} is below the published optimum {t['optimum']}: data error, refusing to score")
        gaps.append((L - t["optimum"]) / t["optimum"])
    g = np.array(gaps)
    m = {"gap_mean": float(g.mean()), "gap_max": float(g.max()), "optimal_share": float(np.mean(g <= 1e-12)), "seconds_mean": float(np.mean(secs))}
    rng = np.random.default_rng(seed); boot = [float(g[rng.integers(0, len(g), len(g))].mean()) for _ in range(2000)]
    m["ci95"] = {"gap_mean": [float(np.percentile(boot, 2.5)), float(np.percentile(boot, 97.5))]}
    m["per_instance"] = {t["name"]: round(x, 5) for t, x in zip(truth, gaps)}
    m["sample"] = f"{len(truth)} TSPLIB instances of {min(len(t['points']) for t in truth)} to {max(len(t['points']) for t in truth)} cities"
    return m
