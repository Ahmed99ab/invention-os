"""Reusable single-cell cohort builder for the biology lab (runs on the runner, with network, outside the sandbox).

A study is two independent public GEO cohorts (development and held-out test), each with case and control samples,
and one cell type. Both cohorts go through the same steps: per-cell QC, the same marker rule for the cell type, the
same normalisation, the genes measured in both, and a seeded cap of cells per sample. Labels and sample identity are
kept only in manifest.json, which the sandbox cannot read. Nothing here knows about any disease.

Samples are named either by GEO sample accession (GSM...) or by the name in the archive's file names."""
import glob, hashlib, json, os, re, shutil, subprocess, tarfile
import numpy as np, scipy.sparse as sp, anndata as ad, scanpy as sc

# Marker rules: a cell is kept when the mean log-normalised expression of `markers` is >= 1.0 and every gene in
# `exclude` is below 1.0 (ambient RNA puts low counts of strong markers into many cells, so a little is tolerated).
CELL_TYPES = {
    "fibroblast":  {"markers": ["COL1A1", "COL1A2", "DCN", "LUM", "PDGFRA"], "exclude": ["PTPRC", "PECAM1", "VWF", "KRT14", "KRT5", "TPSAB1", "MLANA", "RGS5"]},
    "keratinocyte": {"markers": ["KRT14", "KRT5", "KRT1", "KRT10"], "exclude": ["PTPRC", "PECAM1", "COL1A1", "DCN"]},
    "endothelial": {"markers": ["PECAM1", "VWF", "CDH5"], "exclude": ["PTPRC", "COL1A1", "DCN", "KRT14"]},
    "myeloid":     {"markers": ["CD68", "LYZ", "AIF1", "CD14"], "exclude": ["COL1A1", "DCN", "KRT14", "PECAM1", "CD3E"]},
    "t_cell":      {"markers": ["CD3D", "CD3E", "CD2"], "exclude": ["COL1A1", "DCN", "KRT14", "PECAM1", "LYZ"]},
    "pericyte_smc": {"markers": ["RGS5", "ACTA2", "TAGLN", "MYH11"], "exclude": ["PTPRC", "PECAM1", "KRT14", "DCN"]},
    "all":         {"markers": [], "exclude": []},
}
MAX_PER_SAMPLE = 2500
MIN_CELLS_PER_SAMPLE = 50
MAX_ARCHIVE_BYTES = 6 * 1024**3   # free runner: about 14 GB of disk for everything

def raw_url(acc): return f"https://ftp.ncbi.nlm.nih.gov/geo/series/{acc[:-3]}nnn/{acc}/suppl/{acc}_RAW.tar"

def archive_size(url):
    p = subprocess.run(["curl", "-sSIL", "--retry", "3", "-A", "invention-os-compute-lab/1.0", url], capture_output=True, text=True)
    sizes = re.findall(r"(?im)^content-length:\s*(\d+)", p.stdout)
    return int(sizes[-1]) if sizes else None

def fetch(url, path):
    if not os.path.exists(path):
        subprocess.run(["curl", "-sSL", "--retry", "5", "--retry-all-errors", "-A", "invention-os-compute-lab/1.0", "-o", path + ".part", url], check=True)
        os.rename(path + ".part", path)
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""): h.update(b)
    return h.hexdigest()

def _prefix(key):
    return rf"^{re.escape(key)}_" if re.fullmatch(r"GSM\d+", key) else rf"^GSM\d+_{re.escape(key)}[_.]"

def read_sample(work, key):
    """One sample: a 10x .h5, a *matrix.tar.gz archive, or a {barcodes,features|genes,matrix} triplet."""
    files = [f for f in glob.glob(os.path.join(work, "GSM*")) if re.search(_prefix(key), os.path.basename(f))]
    h5 = [f for f in files if f.endswith(".h5")]
    if len(h5) == 1: return sc.read_10x_h5(h5[0])
    d = os.path.join(work, f"s_{key}"); os.makedirs(d, exist_ok=True)
    tgz = [f for f in files if f.endswith((".tar.gz", ".tgz"))]
    if len(tgz) == 1:
        with tarfile.open(tgz[0]) as t: t.extractall(d, filter="data")
    else:
        for kind, alts in (("barcodes.tsv.gz", ("barcodes.tsv.gz",)), ("features.tsv.gz", ("features.tsv.gz", "genes.tsv.gz")), ("matrix.mtx.gz", ("matrix.mtx.gz",))):
            f = [x for x in files if x.endswith(alts)]
            if len(f) != 1: raise SystemExit(f"{key}: expected one *{kind} (or a 10x .h5), found {[os.path.basename(x) for x in files]}")
            shutil.copy(f[0], os.path.join(d, kind))
    mtx = glob.glob(os.path.join(d, "**", "matrix.mtx*"), recursive=True)
    if not mtx: raise SystemExit(f"{key}: no matrix.mtx")
    return sc.read_10x_mtx(os.path.dirname(mtx[0]), var_names="gene_symbols", make_unique=True)

def select(a, rule):
    a.var_names_make_unique()
    a.var["mt"] = a.var_names.str.startswith("MT-")
    sc.pp.calculate_qc_metrics(a, qc_vars=["mt"], inplace=True, percent_top=None, log1p=False)
    a = a[(a.obs.n_genes_by_counts >= 300) & (a.obs.pct_counts_mt < 20)].copy(); n1 = a.n_obs
    if not rule["markers"]: return a, n1
    b = a.copy(); sc.pp.normalize_total(b, target_sum=1e4); sc.pp.log1p(b)
    def cols(genes): return [x for x in genes if x in b.var_names]
    keep = np.asarray(b[:, cols(rule["markers"])].X.mean(axis=1)).ravel() >= 1.0
    ex = cols(rule["exclude"])
    if ex:
        X = b[:, ex].X; mx = np.asarray(X.max(axis=1).toarray() if sp.issparse(X) else X.max(axis=1)).ravel(); keep &= mx < 1.0
    return a[keep].copy(), n1

def build(cohorts, cell_type, out, benchmark_id, seed=20261129):
    """cohorts: {"dev"|"test": {"acc", "paper", "contrast", "samples": {key: 1 case | 0 control}}}. Writes dev/test.h5ad + manifest."""
    rule = CELL_TYPES[cell_type]
    os.makedirs(out, exist_ok=True); work = os.path.join(out, "_raw"); os.makedirs(work, exist_ok=True)
    man = {"benchmark": benchmark_id, "license": "GEO public data (NCBI); cite the original studies", "cell_type": cell_type,
           "rule": {"cell_type": f"mean log-normalised expression of {rule['markers']} >= 1.0 and every one of {rule['exclude']} < 1.0" if rule["markers"] else "all cells",
                    "qc": ">= 300 genes, < 20% mitochondrial counts", "per_sample_cap": MAX_PER_SAMPLE, "min_cells_per_sample": MIN_CELLS_PER_SAMPLE}, "splits": {}}
    rng = np.random.default_rng(seed); objs = {}
    for split, c in cohorts.items():
        acc = c["acc"]; url = raw_url(acc); tar = os.path.join(work, f"{acc}_RAW.tar")
        size = archive_size(url)
        if size is None: raise SystemExit(f"{acc}: no supplementary RAW archive at {url}")
        if size > MAX_ARCHIVE_BYTES: raise SystemExit(f"{acc}: RAW archive is {size / 1024**3:.1f} GB, above the free runner's {MAX_ARCHIVE_BYTES / 1024**3:.0f} GB limit")
        digest = fetch(url, tar)
        want = lambda m: any(re.search(_prefix(k), os.path.basename(m.name)) for k in c["samples"])
        with tarfile.open(tar) as t: t.extractall(work, members=[m for m in t.getmembers() if want(m)], filter="data")
        os.remove(tar)
        parts, stats = [], {}
        for key, label in c["samples"].items():
            a = read_sample(work, key); n0 = a.n_obs
            a, n1 = select(a, rule); n2 = a.n_obs
            if n2 < MIN_CELLS_PER_SAMPLE: raise SystemExit(f"{acc} {key}: only {n2} {cell_type} cells pass the rule (at least {MIN_CELLS_PER_SAMPLE} needed)")
            if a.n_obs > MAX_PER_SAMPLE: a = a[np.sort(rng.choice(a.n_obs, MAX_PER_SAMPLE, replace=False))].copy()
            a.obs = a.obs[["total_counts"]].assign(sample=key, label=int(label))
            a.obs_names = [f"{key}:{x}" for x in a.obs_names]
            parts.append(a); stats[key] = {"label": int(label), "cells": n0, "after_qc": n1, "selected": n2, "used": a.n_obs}
            print(acc, key, stats[key], flush=True)
        objs[split] = (ad.concat(parts, join="inner"), stats, digest)
    genes = sorted(set(objs["dev"][0].var_names) & set(objs["test"][0].var_names))
    if len(genes) < 5000: raise SystemExit(f"only {len(genes)} genes are measured in both cohorts (at least 5000 needed)")
    for split, (a, stats, digest) in objs.items():
        a = a[:, genes].copy(); a.layers["counts"] = a.X.copy()
        sc.pp.normalize_total(a, target_sum=1e4); sc.pp.log1p(a)
        f = f"{split}.h5ad"; a.write_h5ad(os.path.join(out, f), compression="gzip")
        c = cohorts[split]
        man["splits"][split] = {"cohort": c["acc"], "paper": c.get("paper", ""), "contrast": c.get("contrast", ""), "raw_sha256": digest,
                                "file": f, "cells": int(a.n_obs), "genes": len(genes), "samples": stats,
                                "labels": a.obs["label"].astype(int).tolist(), "sample_of_cell": a.obs["sample"].astype(str).tolist()}
    shutil.rmtree(work)
    json.dump(man, open(os.path.join(out, "manifest.json"), "w"))
    summary = {k: {kk: vv for kk, vv in v.items() if kk not in ("labels", "sample_of_cell")} for k, v in man["splits"].items()}
    print(json.dumps(summary, indent=1))
    return summary
