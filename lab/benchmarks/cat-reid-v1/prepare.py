"""Builds benchmark cat-reid-v1 from the public "Cat Individual Images" dataset (Kaggle timost1234/cat-individuals,
CC BY 4.0, one folder per cat). Deterministic: the same source gives the same identities, files and hashes.

Selection: identities with at least 4 photos, ordered by a seeded shuffle; 150 identities for development (used
while the system improves its method) and a disjoint 150 for the held-out test (used once, at the end). Up to 8
photos per identity, resized to at most 320 px on the long side. Usage: python prepare_cat_reid.py SRC_DIR OUT_DIR
"""
import hashlib, json, os, random, sys
from PIL import Image

SEED, PER_SPLIT, MIN_IMGS, MAX_IMGS, SIDE = 20261128, 150, 4, 8, 320
EXT = ('.jpg', '.jpeg', '.png', '.webp')

def main(src, out):
    groups = {}
    for root, _, files in os.walk(src):
        imgs = sorted(f for f in files if f.lower().endswith(EXT))
        if imgs:
            key = os.path.relpath(root, src)
            groups.setdefault(key, []).extend(os.path.join(root, f) for f in imgs)
    ids = sorted(k for k, v in groups.items() if len(v) >= MIN_IMGS)
    print(f"source: {len(groups)} folders with images, {sum(len(v) for v in groups.values())} images; {len(ids)} identities with >= {MIN_IMGS} photos")
    rng = random.Random(SEED); rng.shuffle(ids)
    if len(ids) < 2 * PER_SPLIT: raise SystemExit(f"need {2*PER_SPLIT} identities, found {len(ids)}")
    manifest = {"benchmark": "cat-reid-v1", "source": "https://www.kaggle.com/datasets/timost1234/cat-individuals",
                "license": "CC BY 4.0 (Cat Individual Images)", "seed": SEED, "max_side": SIDE, "splits": {}}
    for split, chosen in (("dev", ids[:PER_SPLIT]), ("test", ids[PER_SPLIT:2 * PER_SPLIT])):
        items = []
        for n, ident in enumerate(chosen):
            files = sorted(groups[ident]); r = random.Random(f"{SEED}:{ident}"); r.shuffle(files)
            for j, f in enumerate(files[:MAX_IMGS]):
                rel = f"{split}/{n:03d}/{j}.jpg"; dst = os.path.join(out, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                im = Image.open(f).convert("RGB"); im.thumbnail((SIDE, SIDE)); im.save(dst, quality=90)
                items.append({"file": rel, "identity": f"{split}-{n:03d}", "source_folder": ident,
                              "source_file": os.path.relpath(f, src), "sha256": hashlib.sha256(open(dst, "rb").read()).hexdigest()})
        manifest["splits"][split] = {"identities": len(chosen), "images": len(items), "items": items}
        print(f"{split}: {len(chosen)} identities, {len(items)} images")
    body = json.dumps(manifest, indent=1, sort_keys=True)
    open(os.path.join(out, "manifest.json"), "w").write(body)
    print("manifest sha256", hashlib.sha256(body.encode()).hexdigest())

if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
