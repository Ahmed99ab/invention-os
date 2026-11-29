"""Runs INSIDE the sandbox (no network, empty environment, no secrets, no labels). Loads the split's fibroblasts,
imports the candidate method and calls score(adata). Writes one score per cell (higher = more like fibrotic skin).
Usage: python shim.py METHOD.py CELLS.h5ad OUT.npy"""
import importlib.util, json, sys, time, traceback
import numpy as np, anndata as ad

def main(method_path, cells_path, out_path):
    spec = importlib.util.spec_from_file_location("method", method_path)
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    a = ad.read_h5ad(cells_path); t0 = time.time()
    s = np.asarray(mod.score(a), dtype=float).ravel()
    if s.shape[0] != a.n_obs: raise ValueError(f"score() returned {s.shape[0]} values for {a.n_obs} cells")
    np.save(out_path, s)
    print(json.dumps({"cells": int(a.n_obs), "genes": int(a.n_vars), "seconds": round(time.time() - t0, 2)}))

if __name__ == "__main__":
    try: main(*sys.argv[1:4])
    except Exception:
        traceback.print_exc(); sys.exit(1)
