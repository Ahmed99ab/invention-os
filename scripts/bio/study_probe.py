"""Real-data check of the engine's study path (runs on a GitHub runner, which can reach NCBI):
1. the same GEO E-utilities query src/compute/studies.ts geoSearch sends, and the fields it reads;
2. a study spec for the known keloid / systemic sclerosis cohorts written the way the engine writes one (GSM
   accessions, resolved from GEO sample titles), built by the template's prepare.py. Usage: study_probe.py OUT_DIR"""
import json, os, re, subprocess, sys, time, urllib.parse, urllib.request
E = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/"
def get(path):
    time.sleep(0.4)
    return json.load(urllib.request.urlopen(urllib.request.Request(E + path, headers={"User-Agent": "invention-os-biolab/1.0"}), timeout=60))
SC = re.compile(r"single[- ]?cell|single[- ]nucle|scRNA|snRNA|10x|chromium|droplet", re.I)
def search(term, n=20):
    q = f'({term}) AND gse[ETYP] AND "Homo sapiens"[Organism] AND "expression profiling by high throughput sequencing"[DataSet Type]'
    ids = get(f"esearch.fcgi?db=gds&retmode=json&retmax={n}&term={urllib.parse.quote(q)}")["esearchresult"]["idlist"]
    if not ids: return []
    r = get(f"esummary.fcgi?db=gds&retmode=json&id={','.join(ids)}")["result"]
    return [r[i] for i in r.get("uids", []) if r[i].get("accession", "").startswith("GSE")]
for term in ["keloid single cell", "fetal skin wound scarless", "systemic sclerosis skin single cell", "hypertrophic scar fibroblast"]:
    res = search(term)
    print(f"\n## {term}: {len(res)} series")
    for x in res[:12]:
        print(f"  {x['accession']:11} n={x.get('n_samples'):>4} supp={x.get('suppfile','')!r:14} pubmed={x.get('pubmedids')} sc={bool(SC.search(x.get('title','') + ' ' + x.get('summary','')))} samples[0]={(x.get('samples') or [{}])[0]}  {x.get('title','')[:90]}")
def series(acc):
    ids = get(f"esearch.fcgi?db=gds&retmode=json&term={acc}[ACCN]+AND+gse[ETYP]")["esearchresult"]["idlist"]
    r = get(f"esummary.fcgi?db=gds&retmode=json&id={ids[0]}")["result"]; return r[r["uids"][0]]
want = {"dev": ("GSE163973", {"human_keloid_sample1": 1, "human_keloid_sample2": 1, "human_keloid_sample3": 1, "human_normal_scar_sample1": 0, "human_normal_scar_sample2": 0, "human_normal_scar_sample3": 0}),
        "test": ("GSE299141", {"p1_skin": 1, "p4_skin": 1, "p5_skin": 1, "p7_skin": 1, "p8_skin": 1, "hc6_skin": 0, "hc9_skin": 0, "hc10_skin": 0, "hc11_skin": 0})}
spec = {"id": "skin-study-probe0001", "cell_type": "fibroblast"}
for split, (acc, names) in want.items():
    s = series(acc); print(f"\n{acc}: {len(s['samples'])} samples, e.g. {s['samples'][:4]}, supp {s.get('suppfile')}, pubmed {s.get('pubmedids')}")
    def gsm_for(name):
        hits = [x["accession"] for x in s["samples"] if x["title"].strip().lower() == name.lower()]
        return hits[0] if len(hits) == 1 else None
    m = {n: gsm_for(n) for n in names}; print("  title -> GSM:", m)
    if None in m.values(): sys.exit(f"could not resolve every sample title of {acc}")
    spec[split] = {"gse": acc, "title": s["title"], "case": [m[n] for n, l in names.items() if l], "control": [m[n] for n, l in names.items() if not l], "case_label": "case", "control_label": "control"}
json.dump(spec, open("/tmp/spec.json", "w"), indent=1); print(json.dumps(spec, indent=1))
t0 = time.time()
r = subprocess.run([sys.executable, "lab/benchmarks/scrna-study-v1/prepare.py", sys.argv[1], "/tmp/spec.json"])
print(f"prepare: exit {r.returncode} after {round(time.time() - t0)}s"); sys.exit(r.returncode)
