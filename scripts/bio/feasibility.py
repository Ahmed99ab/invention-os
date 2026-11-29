"""Feasibility probe for the computational biology lab (read-only; no secrets). Runs on a GitHub runner, which can
reach the public data hosts that the development container cannot. Writes bio-feasibility.json and prints a summary."""
import json, os, re, subprocess, sys, time, urllib.parse, urllib.request

UA = {"user-agent": "invention-os-feasibility/1.0"}
def get(url, timeout=60):
    for i in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r: return r.read().decode("utf-8", "replace")
        except Exception as e:
            err = e; time.sleep(3 * (i + 1))
    return f"ERROR {err}"

out = {"geo": {}, "cellxgene": [], "installs": {}, "machine": {}}
E = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
QUERIES = {
    "keloid single cell": 'keloid AND ("single cell" OR scRNA-seq) AND gse[ETYP]',
    "hypertrophic scar single cell": '"hypertrophic scar" AND ("single cell" OR scRNA-seq) AND gse[ETYP]',
    "fetal wound scarless": '(fetal OR embryonic) AND wound AND (scarless OR regeneration) AND skin AND gse[ETYP]',
    "En1 fibroblast": '(En1 OR Engrailed) AND fibroblast AND gse[ETYP]',
    "wound fibroblast single cell": 'wound AND fibroblast AND ("single cell" OR scRNA-seq) AND skin AND gse[ETYP]',
    "YAP fibroblast skin": '(YAP OR verteporfin) AND fibroblast AND skin AND gse[ETYP]',
    "systemic sclerosis skin single cell": '"systemic sclerosis" AND skin AND ("single cell" OR scRNA-seq) AND gse[ETYP]',
}
for name, term in QUERIES.items():
    s = get(f"{E}/esearch.fcgi?db=gds&retmax=12&retmode=json&term={urllib.parse.quote(term)}")
    try: ids = json.loads(s)["esearchresult"]["idlist"]
    except Exception: out["geo"][name] = {"error": s[:300]}; continue
    rows = []
    if ids:
        summ = json.loads(get(f"{E}/esummary.fcgi?db=gds&retmode=json&id={','.join(ids)}"))["result"]
        for i in ids:
            r = summ.get(i, {}); acc = r.get("accession", "")
            rows.append({"acc": acc, "title": r.get("title", "")[:160], "taxon": r.get("taxon"), "n": r.get("n_samples"), "type": r.get("gdstype", "")[:60], "suppl": r.get("suppfile", "")[:80], "pdat": r.get("pdat")})
            time.sleep(0.4)
    out["geo"][name] = rows; time.sleep(0.5)

# Supplementary file sizes for the series found (HTTPS listing of the GEO FTP mirror).
seen = sorted({r["acc"] for v in out["geo"].values() if isinstance(v, list) for r in v if r["acc"].startswith("GSE")})
out["suppl_files"] = {}
for acc in seen[:40]:
    stub = acc[:-3] + "nnn"
    html = get(f"https://ftp.ncbi.nlm.nih.gov/geo/series/{stub}/{acc}/suppl/", 30)
    out["suppl_files"][acc] = re.findall(r'href="([^"/?][^"]*)">[^<]*</a>\s+\S+\s+\S+\s+(\S+)', html)[:15]

# CELLxGENE: curated, standardised h5ad datasets on skin.
try:
    cols = json.loads(get("https://api.cellxgene.cziscience.com/curation/v1/collections", 120))
    for c in cols:
        txt = (c.get("name", "") + " " + c.get("description", "")).lower()
        if re.search(r"skin|keloid|scar|fibro|wound|dermal|scleros", txt):
            ds = c.get("datasets", [])
            out["cellxgene"].append({"name": c.get("name", "")[:150], "doi": c.get("doi"), "datasets": len(ds),
                                     "cells": sum(d.get("cell_count", 0) or 0 for d in ds),
                                     "tissues": sorted({t.get("label") for d in ds for t in d.get("tissue", [])})[:8],
                                     "diseases": sorted({t.get("label") for d in ds for t in d.get("disease", [])})[:8]})
except Exception as e: out["cellxgene"] = [{"error": str(e)[:300]}]

# BioModels: curated kinetic models of the pathways named by the owner.
out["biomodels"] = {}
for q in ["TGF-beta", "YAP TAZ", "wound healing", "fibroblast", "fibrosis"]:
    s = get(f"https://www.ebi.ac.uk/biomodels/search?query={urllib.parse.quote(q)}%20AND%20curationstatus%3A%22Manually%20curated%22&numResults=10&format=json")
    try: out["biomodels"][q] = [{"id": m.get("id"), "name": m.get("name", "")[:120]} for m in json.loads(s).get("models", [])]
    except Exception: out["biomodels"][q] = s[:200]

out["machine"] = {"cores": os.cpu_count(), "mem": subprocess.run(["free", "-g"], capture_output=True, text=True).stdout, "disk": subprocess.run(["df", "-h", "/"], capture_output=True, text=True).stdout}
json.dump(out, open("bio-feasibility.json", "w"), indent=1)
print(json.dumps(out, indent=1)[:60000])
