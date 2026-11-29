"""Prepares one engine-designed study for template scrna-study-v1. Usage: python prepare.py OUT_DIR SPEC.json
The spec was checked by the engine (src/compute/studies.ts validStudy); it is checked again here, because this
script downloads data. All processing is in lab/bio/scrna.py, the same for every study."""
import json, os, re, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "bio"))
import scrna

def cohorts(spec):
    out = {}
    for split in ("dev", "test"):
        c = spec[split]
        if not re.fullmatch(r"GSE\d{3,9}", c["gse"]): raise SystemExit(f"bad accession {c['gse']}")
        keys = list(c["case"]) + list(c["control"])
        if not all(re.fullmatch(r"GSM\d{3,10}", k) for k in keys): raise SystemExit("samples must be GSM accessions")
        out[split] = {"acc": c["gse"], "paper": c.get("title", ""), "contrast": f"{c.get('case_label', 'case')} vs {c.get('control_label', 'control')}",
                      "samples": {**{k: 1 for k in c["case"]}, **{k: 0 for k in c["control"]}}}
    if out["dev"]["acc"] == out["test"]["acc"]: raise SystemExit("development and test cohorts must be different series")
    return out

if __name__ == "__main__":
    spec = json.load(open(sys.argv[2]))
    if spec.get("cell_type") not in scrna.CELL_TYPES: raise SystemExit(f"unknown cell type {spec.get('cell_type')}")
    scrna.build(cohorts(spec), spec["cell_type"], sys.argv[1], spec["id"])
