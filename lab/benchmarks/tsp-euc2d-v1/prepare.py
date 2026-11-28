"""Builds benchmark tsp-euc2d-v1 from TSPLIB (Reinelt, Universitaet Heidelberg; free for research), symmetric
Euclidean instances whose optimal tour lengths are published. Downloads each instance from the official site, with a
public mirror as fallback, checks it parses as EUC_2D with the stated dimension, and records its sha256.
Development split: 10 instances of 51-105 cities. Test split: a disjoint 10 instances of 130-280 cities.
Usage: python prepare.py OUT_DIR"""
import gzip, hashlib, json, os, sys, urllib.request

# Published optimal tour lengths (TSPLIB, STSP optimal solutions table).
DEV = {"eil51": 426, "berlin52": 7542, "st70": 675, "eil76": 538, "pr76": 108159, "kroA100": 21282, "kroC100": 20749, "rd100": 7910, "eil101": 629, "lin105": 14379}
TEST = {"ch130": 6110, "ch150": 6528, "kroA150": 26524, "pr152": 73682, "rat195": 2323, "d198": 15780, "kroA200": 29368, "ts225": 126643, "pr226": 80369, "a280": 2579}
SOURCES = ["http://comopt.ifi.uni-heidelberg.de/software/TSPLIB95/tsp/{n}.tsp.gz", "https://raw.githubusercontent.com/mastqe/tsplib/master/{n}.tsp"]

def fetch(name):
    errors = []
    for s in SOURCES:
        url = s.format(n=name)
        try:
            raw = urllib.request.urlopen(urllib.request.Request(url, headers={"user-agent": "invention-os-compute-lab/1.0"}), timeout=60).read()
            return (gzip.decompress(raw) if url.endswith(".gz") else raw).decode("latin-1"), url
        except Exception as e: errors.append(f"{url}: {e}")
    raise SystemExit(f"could not download {name}: {errors}")

def parse(text):
    head, pts, in_coords = {}, [], False
    for line in text.splitlines():
        line = line.strip()
        if not line or line == "EOF": continue
        if line.startswith("NODE_COORD_SECTION"): in_coords = True; continue
        if in_coords:
            parts = line.split()
            if len(parts) >= 3: pts.append([float(parts[1]), float(parts[2])])
        elif ":" in line:
            k, v = line.split(":", 1); head[k.strip()] = v.strip()
    return head, pts

def verify(name, pts, opt):
    """Where TSPLIB publishes the optimal tour, its EUC_2D length must equal the optimum we score against."""
    try:
        raw = urllib.request.urlopen(f"http://comopt.ifi.uni-heidelberg.de/software/TSPLIB95/tsp/{name}.opt.tour.gz", timeout=30).read()
    except Exception:
        return False
    tour, on = [], False
    for line in gzip.decompress(raw).decode("latin-1").splitlines():
        line = line.strip()
        if line.startswith("TOUR_SECTION"): on = True; continue
        if on:
            for x in line.split():
                if x in ("-1", "EOF"): on = False; break
                tour.append(int(x) - 1)
    nint = lambda a, b: int(((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2) ** 0.5 + 0.5)
    L = sum(nint(pts[tour[i]], pts[tour[(i + 1) % len(tour)]]) for i in range(len(tour)))
    if sorted(tour) != list(range(len(pts))) or L != opt: raise SystemExit(f"{name}: published optimal tour has length {L}, expected {opt}")
    return True

def main(out):
    os.makedirs(out, exist_ok=True)
    man = {"benchmark": "tsp-euc2d-v1", "source": "TSPLIB 95 (http://comopt.ifi.uni-heidelberg.de/software/TSPLIB95/)", "license": "TSPLIB: freely available for research", "splits": {}}
    for split, chosen in (("dev", DEV), ("test", TEST)):
        items = []
        for name, opt in chosen.items():
            text, url = fetch(name); head, pts = parse(text)
            if head.get("EDGE_WEIGHT_TYPE") != "EUC_2D": raise SystemExit(f"{name}: expected EUC_2D, got {head.get('EDGE_WEIGHT_TYPE')}")
            if int(head.get("DIMENSION", -1)) != len(pts): raise SystemExit(f"{name}: dimension {head.get('DIMENSION')} but {len(pts)} coordinates")
            rel = f"{split}/{name}.json"; os.makedirs(os.path.join(out, split), exist_ok=True)
            body = json.dumps({"name": name, "points": pts}); open(os.path.join(out, rel), "w").write(body)
            verified = verify(name, pts, opt)
            items.append({"file": rel, "name": name, "n": len(pts), "optimum": opt, "optimum_verified": verified, "url": url, "sha256": hashlib.sha256(text.encode("latin-1")).hexdigest()})
            print(f"{split}: {name} n={len(pts)} optimum {opt} ({'checked against the published optimal tour' if verified else 'published value; optimal tour not available'}) from {url}")
        man["splits"][split] = {"instances": len(items), "items": items}
    body = json.dumps(man, indent=1, sort_keys=True)
    open(os.path.join(out, "manifest.json"), "w").write(body)
    print("manifest sha256", hashlib.sha256(body.encode()).hexdigest())

if __name__ == "__main__":
    main(sys.argv[1])
