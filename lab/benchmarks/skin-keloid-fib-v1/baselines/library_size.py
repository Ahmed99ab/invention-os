"""Trusted negative control: total RNA counts per cell, a technical quantity with no biology in it. If it separates
keloid from control, the groups differ technically, and a method must do better than this confound."""
import numpy as np
def score(adata):
    return np.asarray(adata.layers["counts"].sum(axis=1)).ravel()
