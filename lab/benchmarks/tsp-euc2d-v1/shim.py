"""Runs INSIDE the sandbox (no network, empty environment, no secrets, no optima). Imports the candidate method and
calls solve(points) on each instance, with a time limit per instance. Writes the tours and the seconds each took.
Usage: python shim.py METHOD.py INSTANCES.json OUT.npy"""
import importlib.util, json, signal, sys, time, traceback
import numpy as np

LIMIT = 20   # seconds per instance

def main(method_path, inst_path, out_path):
    spec = importlib.util.spec_from_file_location("method", method_path)
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    inst = json.load(open(inst_path))["instances"]
    width = max(len(p) for p in inst) + 1; rows = []
    def alarm(*_): raise TimeoutError(f"solve() took longer than {LIMIT} s on one instance")
    signal.signal(signal.SIGALRM, alarm)
    for k, pts in enumerate(inst):
        P = np.asarray(pts, dtype=float); t0 = time.time(); signal.alarm(LIMIT)
        tour = list(mod.solve(P)); signal.alarm(0); dt = time.time() - t0
        if len(tour) != len(P): raise ValueError(f"instance {k}: solve() returned {len(tour)} cities for {len(P)}")
        row = np.full(width, -1.0); row[:len(P)] = tour; row[-1] = dt; rows.append(row)
    np.save(out_path, np.stack(rows))
    print(json.dumps({"instances": len(inst), "seconds": round(sum(r[-1] for r in rows), 2)}))

if __name__ == "__main__":
    try: main(*sys.argv[1:4])
    except Exception:
        traceback.print_exc(); sys.exit(1)
