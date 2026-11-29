"""Trusted baseline: expression of one collagen gene (COL1A1). A method that only says "more collagen" must not pass."""
import numpy as np
def score(adata):
    x = adata[:, "COL1A1"].X
    return np.asarray(x.toarray() if hasattr(x, "toarray") else x).ravel()
