"""Runs INSIDE the sandbox (no network, empty environment, no secrets, no labels). Imports the candidate method,
calls embed() on the listed images in a fixed order, and writes the embeddings. It never sees identities.
Usage: python sandbox_shim.py METHOD.py IMAGE_LIST.txt OUT.npy"""
import importlib.util, json, sys, time, traceback
import numpy as np
from PIL import Image

def main(method_path, list_path, out_path):
    spec = importlib.util.spec_from_file_location("method", method_path)
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    paths = [l.strip() for l in open(list_path) if l.strip()]
    t0 = time.time(); batch = int(getattr(mod, "BATCH_SIZE", 32)); vecs = []
    for i in range(0, len(paths), batch):
        imgs = [Image.open(p).convert("RGB") for p in paths[i:i + batch]]
        v = np.asarray(mod.embed(imgs), dtype=np.float32)
        if v.ndim != 2 or v.shape[0] != len(imgs): raise ValueError(f"embed() must return shape (n_images, dim); got {v.shape} for {len(imgs)} images")
        if not np.all(np.isfinite(v)): raise ValueError("embed() returned NaN or infinite values")
        vecs.append(v)
    E = np.concatenate(vecs); np.save(out_path, E)
    print(json.dumps({"images": len(paths), "dim": int(E.shape[1]), "seconds": round(time.time() - t0, 2)}))

if __name__ == "__main__":
    try: main(*sys.argv[1:4])
    except Exception:
        traceback.print_exc(); sys.exit(1)
