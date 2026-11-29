"""Second feasibility probe: details of the CELLxGENE "Human and mouse dermal fibroblast atlas" (keloid, localized
scleroderma, injury, normal) and of three GEO series on scarring vs regeneration. Read-only, no secrets."""
import json, os, subprocess, sys, urllib.request
UA = {"user-agent": "invention-os-feasibility/1.0"}
def get(u, t=120): return urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=t).read()
cols = json.loads(get("https://api.cellxgene.cziscience.com/curation/v1/collections"))
hits = [c for c in cols if "dermal fibroblast atlas" in c.get("name", "").lower()]
out = {}
for c in hits:
    full = json.loads(get(f"https://api.cellxgene.cziscience.com/curation/v1/collections/{c['collection_id']}"))
    out["collection"] = {k: full.get(k) for k in ("collection_id", "name", "doi", "description", "links")}
    out["datasets"] = []
    for d in full.get("datasets", []):
        assets = [{"type": a.get("filetype"), "url": a.get("url"), "bytes": a.get("filesize")} for a in d.get("assets", [])]
        out["datasets"].append({"id": d.get("dataset_id"), "title": d.get("title"), "cells": d.get("cell_count"), "organism": [o["label"] for o in d.get("organism", [])],
                                "disease": [o["label"] for o in d.get("disease", [])], "assets": assets})
print(json.dumps(out, indent=1)[:8000])
# Download the human dataset (smallest h5ad with Homo sapiens) and describe it.
human = [d for d in out.get("datasets", []) if "Homo sapiens" in d["organism"]]
for d in human[:1]:
    a = [x for x in d["assets"] if x["type"] == "H5AD"][0]
    print("downloading", a["url"], a["bytes"])
    subprocess.run(["curl", "-sSL", "--retry", "4", "-o", "/tmp/atlas.h5ad", a["url"]], check=True)
    import anndata as ad, pandas as pd
    A = ad.read_h5ad("/tmp/atlas.h5ad", backed="r")
    obs = A.obs
    print("shape", A.shape); print("obs columns", list(obs.columns))
    for col in ["disease", "tissue", "development_stage", "assay", "cell_type", "suspension_type", "is_primary_data"]:
        if col in obs: print(f"\n{col}:\n", obs[col].value_counts().head(15).to_string())
    for grp in ["donor_id", "sample_id", "study", "dataset", "batch", "Study", "orig.ident", "sample"]:
        if grp in obs:
            t = obs.groupby([grp, "disease"], observed=True).size().reset_index(name="cells")
            t = t[t.cells > 0]; print(f"\n{grp} x disease ({t[grp].nunique()} groups):\n", t.groupby("disease", observed=True).agg(groups=(grp, "nunique"), cells=("cells", "sum")).to_string())
            print(t.head(60).to_string())
    t = obs.groupby(["Author", "disease", "Condition", "Sample location"], observed=True).agg(donors=("donor_id", "nunique"), cells=("donor_id", "size")).reset_index()
    print("\nAuthor x disease x condition x location:\n", t[t.cells > 0].to_string())
    print("\nCondition (other):", obs["Condition (other)"].value_counts().head(20).to_dict())
    print("\nX sample", A.X[:3, :8] if not hasattr(A.X, "toarray") else A.X[:3].toarray()[:, :8]); print("var head", A.var.head(3).to_string())
    extra = [c for c in obs.columns if obs[c].dtype.name == "category" and obs[c].nunique() < 40 and c not in ("disease",)]
    for c in extra[:12]: print(f"\n{c}:", obs[c].value_counts().head(12).to_dict())
    print("var columns", list(A.var.columns)[:10], "X", type(A.X), "raw", A.raw is not None)
