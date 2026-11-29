"""Builds benchmark skin-fibrosis-fib-v1 from two independent public cohorts of different skin fibroses (GEO, 10x
Genomics scRNA-seq):
  dev  GSE163973 (Deng et al. 2021, Nat Commun): dermis of 3 keloids and 3 normal scars.
  test GSE299141 (independent group, 2025): skin of 5 systemic sclerosis patients and 4 healthy donors.
(GSE282885, keloid vs normal skin, was tried first and dropped: its samples are mostly epidermis, and one control
sample yielded no fibroblasts at all.)
Both cohorts go through the same steps: per-cell QC, fibroblast selection by the same marker rule, the same
normalisation, the same gene set (genes measured in both), and at most 2,500 fibroblasts per sample (seeded).
Labels (keloid or not) and sample identity are kept only in manifest.json, which the sandbox cannot read.
Usage: python prepare.py OUT_DIR"""
import glob, gzip, hashlib, json, os, re, shutil, subprocess, sys, tarfile, urllib.request
import numpy as np, scipy.sparse as sp, anndata as ad, scanpy as sc

COHORTS = {
    "dev": {"acc": "GSE163973", "paper": "Deng CC et al. Nat Commun 2021;12:3709 (doi 10.1038/s41467-021-24110-y)",
            "samples": {"KL1": 1, "KL2": 1, "KL3": 1, "NS1": 0, "NS2": 0, "NS3": 0}, "contrast": "keloid vs normal scar"},
    "test": {"acc": "GSE299141", "paper": "GEO GSE299141 (scRNA-seq of skin and PBMC samples of systemic sclerosis patients and healthy controls)",
             "samples": {"p1_skin": 1, "p4_skin": 1, "p5_skin": 1, "p7_skin": 1, "p8_skin": 1, "hc6_skin": 0, "hc9_skin": 0, "hc10_skin": 0, "hc11_skin": 0}, "contrast": "systemic sclerosis vs healthy skin"},
}
FIB = ["COL1A1", "COL1A2", "DCN", "LUM", "PDGFRA"]                     # fibroblast markers
OTHER = ["PTPRC", "PECAM1", "VWF", "KRT14", "KRT5", "TPSAB1", "MLANA", "RGS5"]   # immune, endothelial, keratinocyte, mast, melanocyte, pericyte
OTHER_MAX = 1.0   # ambient RNA puts low keratin counts into many cells, so a little is tolerated
MAX_PER_SAMPLE = 2500

def fetch(url, path):
    if not os.path.exists(path):
        subprocess.run(["curl", "-sSL", "--retry", "5", "--retry-all-errors", "-A", "invention-os-compute-lab/1.0", "-o", path + ".part", url], check=True)
        os.rename(path + ".part", path)
    return hashlib.sha256(open(path, "rb").read()).hexdigest()

def read_sample(work, name):
    """A sample is either one GSM*_<name>_*matrix.tar.gz archive or a GSM*_<name>_*{barcodes,features,matrix} triplet."""
    files = [f for f in glob.glob(os.path.join(work, "GSM*")) if re.search(rf"^GSM\d+_{re.escape(name)}_", os.path.basename(f))]
    d = os.path.join(work, f"s_{name}"); os.makedirs(d, exist_ok=True)
    tgz = [f for f in files if f.endswith(".tar.gz")]
    if len(tgz) == 1:
        with tarfile.open(tgz[0]) as t: t.extractall(d, filter="data")
    else:
        for kind in ("barcodes.tsv.gz", "features.tsv.gz", "matrix.mtx.gz"):
            f = [x for x in files if x.endswith(kind)]
            if len(f) != 1: raise SystemExit(f"{name}: expected one *{kind}, found {f}")
            shutil.copy(f[0], os.path.join(d, kind))
    mtx = glob.glob(os.path.join(d, "**", "matrix.mtx*"), recursive=True)
    if not mtx: raise SystemExit(f"{name}: no matrix.mtx")
    return sc.read_10x_mtx(os.path.dirname(mtx[0]), var_names="gene_symbols", make_unique=True)

def main(out):
    os.makedirs(out, exist_ok=True); work = os.path.join(out, "_raw"); os.makedirs(work, exist_ok=True)
    man = {"benchmark": "skin-fibrosis-fib-v1", "license": "GEO public data (NCBI); cite the original studies", "rule": {"fibroblast": f"mean log-normalised expression of {FIB} >= 1.0 and every one of {OTHER} < {OTHER_MAX}", "qc": ">= 300 genes, < 20% mitochondrial counts", "per_sample_cap": MAX_PER_SAMPLE}, "splits": {}}
    rng = np.random.default_rng(20261129); objs = {}
    for split, c in COHORTS.items():
        acc = c["acc"]; tar = os.path.join(work, f"{acc}_RAW.tar")
        digest = fetch(f"https://ftp.ncbi.nlm.nih.gov/geo/series/{acc[:-3]}nnn/{acc}/suppl/{acc}_RAW.tar", tar)
        want = lambda m: any(re.search(rf"^GSM\d+_{re.escape(n)}_", os.path.basename(m.name)) for n in c["samples"])
        with tarfile.open(tar) as t: t.extractall(work, members=[m for m in t.getmembers() if want(m)], filter="data")
        os.remove(tar)
        parts, stats = [], {}
        for name, label in c["samples"].items():
            a = read_sample(work, name); n0 = a.n_obs
            a.var["mt"] = a.var_names.str.startswith("MT-")
            sc.pp.calculate_qc_metrics(a, qc_vars=["mt"], inplace=True, percent_top=None, log1p=False)
            a = a[(a.obs.n_genes_by_counts >= 300) & (a.obs.pct_counts_mt < 20)].copy(); n1 = a.n_obs
            b = a.copy(); sc.pp.normalize_total(b, target_sum=1e4); sc.pp.log1p(b)
            def mean(genes): g = [x for x in genes if x in b.var_names]; return np.asarray(b[:, g].X.mean(axis=1)).ravel()
            def mx(genes): g = [x for x in genes if x in b.var_names]; X = b[:, g].X; return np.asarray((X.max(axis=1).toarray() if sp.issparse(X) else X.max(axis=1))).ravel()
            keep = (mean(FIB) >= 1.0) & (mx(OTHER) < OTHER_MAX)
            a = a[keep].copy(); n2 = a.n_obs
            if a.n_obs > MAX_PER_SAMPLE: a = a[np.sort(rng.choice(a.n_obs, MAX_PER_SAMPLE, replace=False))].copy()
            a.obs = a.obs[["total_counts"]].assign(sample=name, label=label)
            a.obs_names = [f"{name}:{x}" for x in a.obs_names]
            parts.append(a); stats[name] = {"label": label, "cells": n0, "after_qc": n1, "fibroblasts": n2, "used": a.n_obs}
            print(acc, name, stats[name], flush=True)
        objs[split] = (ad.concat(parts, join="inner"), stats, digest)
    genes = sorted(set(objs["dev"][0].var_names) & set(objs["test"][0].var_names))
    for split, (a, stats, digest) in objs.items():
        a = a[:, genes].copy(); a.layers["counts"] = a.X.copy()
        sc.pp.normalize_total(a, target_sum=1e4); sc.pp.log1p(a)
        f = f"{split}.h5ad"; a.write_h5ad(os.path.join(out, f), compression="gzip")
        man["splits"][split] = {"cohort": COHORTS[split]["acc"], "paper": COHORTS[split]["paper"], "contrast": COHORTS[split]["contrast"], "raw_sha256": digest,
                                "file": f, "cells": int(a.n_obs), "genes": len(genes), "samples": stats,
                                "labels": a.obs["label"].astype(int).tolist(), "sample_of_cell": a.obs["sample"].astype(str).tolist()}
    shutil.rmtree(work)
    json.dump(man, open(os.path.join(out, "manifest.json"), "w"))
    print(json.dumps({k: {kk: vv for kk, vv in v.items() if kk not in ("labels", "sample_of_cell")} for k, v in man["splits"].items()}, indent=1))

if __name__ == "__main__":
    main(sys.argv[1])
