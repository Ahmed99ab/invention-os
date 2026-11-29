"""Diagnostic: why so few fibroblasts pass the marker rule in GSE282885. Reads each sample, prints the feature file
layout, QC distributions and marker detection rates."""
import glob, os, subprocess, tarfile, numpy as np, scanpy as sc, scipy.sparse as sp
w = "/tmp/diag"; os.makedirs(w, exist_ok=True); acc = "GSE282885"; tar = f"{w}/{acc}.tar"
subprocess.run(["curl", "-sSL", "--retry", "5", "-o", tar, f"https://ftp.ncbi.nlm.nih.gov/geo/series/GSE282nnn/{acc}/suppl/{acc}_RAW.tar"], check=True)
tarfile.open(tar).extractall(w, filter="data")
for tgz in sorted(glob.glob(f"{w}/GSM*.tar.gz")):
    d = tgz[:-7]; os.makedirs(d, exist_ok=True); tarfile.open(tgz).extractall(d, filter="data")
    files = sorted(glob.glob(f"{d}/**/*", recursive=True)); print("\n##", os.path.basename(tgz), [f.replace(d, "") for f in files if os.path.isfile(f)])
    mtx = [f for f in files if "matrix.mtx" in f][0]; a = sc.read_10x_mtx(os.path.dirname(mtx), var_names="gene_symbols", make_unique=True)
    print("shape", a.shape, "var head", list(a.var_names[:5]), list(a.var.columns))
    a.var["mt"] = a.var_names.str.startswith("MT-"); sc.pp.calculate_qc_metrics(a, qc_vars=["mt"], inplace=True, percent_top=None, log1p=False)
    print("n_genes quantiles", np.percentile(a.obs.n_genes_by_counts, [5, 25, 50, 75, 95]).round(), "pct_mt quantiles", np.percentile(a.obs.pct_counts_mt, [5, 25, 50, 75, 95]).round(1))
    b = a[a.obs.n_genes_by_counts >= 300].copy(); sc.pp.normalize_total(b, target_sum=1e4); sc.pp.log1p(b)
    for g in ["COL1A1", "COL1A2", "DCN", "LUM", "PDGFRA", "PTPRC", "KRT14", "PECAM1", "RGS5", "ACTA2"]:
        if g in b.var_names: x = b[:, g].X; x = np.asarray(x.toarray() if sp.issparse(x) else x).ravel(); print(f"  {g:7} detected {np.mean(x > 0):.2f} mean {x.mean():.2f}")
    fib = np.asarray(b[:, ["COL1A1", "COL1A2", "DCN", "LUM", "PDGFRA"]].X.mean(axis=1)).ravel()
    print("  fib-score quantiles", np.percentile(fib, [50, 75, 90, 95, 99]).round(2), "cells >=1.0:", int((fib >= 1).sum()), ">=0.5:", int((fib >= .5).sum()))
