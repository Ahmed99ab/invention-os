"""Trusted baseline: a random score per cell (chance, AUROC about 0.5). Any real method must beat it."""
import numpy as np
def score(adata):
    return np.random.default_rng(0).random(adata.n_obs)
