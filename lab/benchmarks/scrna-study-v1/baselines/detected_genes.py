"""Trusted negative control: number of genes detected per cell, a technical quality measure. A method must beat it."""
import numpy as np
def score(adata):
    return np.asarray((adata.layers["counts"] > 0).sum(axis=1)).ravel().astype(float)
