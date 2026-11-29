"""Third feasibility probe: sample design and file layout of GEO series with within-study controls (scar vs
regeneration, keloid vs normal, SSc vs healthy). Reads filelist.txt and the series matrix headers only."""
import gzip, io, re, sys, urllib.request
UA = {"user-agent": "invention-os-feasibility/1.0"}
def get(u, t=120): return urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=t).read()
for acc in sys.argv[1:]:
    stub = acc[:-3] + "nnn"; base = f"https://ftp.ncbi.nlm.nih.gov/geo/series/{stub}/{acc}"
    print(f"\n######## {acc}")
    try:
        html = get(f"{base}/suppl/").decode()
        print("suppl:", re.findall(r'href="([^"/?][^"]*)">[^<]*</a>\s+\S+\s+\S+\s+(\S+)', html))
    except Exception as e: print("suppl error", e)
    try: print("filelist:\n" + get(f"{base}/suppl/filelist.txt").decode()[:2500])
    except Exception as e: print("no filelist", e)
    try:
        html = get(f"{base}/matrix/").decode(); mats = re.findall(r'href="([^"]+series_matrix\.txt\.gz)"', html)
        for m in mats[:2]:
            txt = gzip.decompress(get(f"{base}/matrix/{m}")).decode("utf-8", "replace")
            for line in txt.splitlines():
                if line.startswith(("!Series_title", "!Series_summary", "!Series_overall_design", "!Sample_title", "!Sample_source_name", "!Sample_characteristics", "!Sample_organism", "!Sample_library_strategy", "!Series_pubmed_id", "!Sample_geo_accession")):
                    print(line[:700])
    except Exception as e: print("matrix error", e)
