"""Trusted non-learning baseline: a 3D HSV colour histogram (8x8x8) of the centre 80% of the photo.
It shows how far colour alone gets, so that a learned method must beat more than coat colour."""
import numpy as np
BATCH_SIZE = 64
def embed(images):
    out = []
    for im in images:
        w, h = im.size; im = im.crop((int(w * .1), int(h * .1), int(w * .9), int(h * .9))).convert("HSV")
        a = np.asarray(im).reshape(-1, 3) // 32
        hist = np.bincount(a[:, 0] * 64 + a[:, 1] * 8 + a[:, 2], minlength=512).astype(np.float32)
        out.append(np.sqrt(hist / max(hist.sum(), 1)))
    return np.stack(out)
