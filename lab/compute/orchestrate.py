"""Compute lab runner (trusted). Pulls compute experiments from the engine, runs each version of the engine-written
method inside the sandbox, scores it with the trusted evaluator, and reports. Writes every log, code version and
result to EVIDENCE_DIR for the run's artifact.

The sandbox: a separate Unix user (no access to this process's environment or files), a fresh network namespace
with no interfaces (no network at all), an empty environment, a time limit, and a flat folder of photos with random
names (no identities). Labels exist only in this process's memory.
Env: ENGINE_URL, ENGINE_TOKEN, CF_ACCESS_CLIENT_ID/SECRET, DATA_DIR, EVIDENCE_DIR, RUN_URL, SANDBOX_PY."""
import hashlib, json, os, platform, random, shutil, subprocess, sys, time, urllib.request
import numpy as np
from evaluate import evaluate

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE, TOKEN = os.environ["ENGINE_URL"], os.environ["ENGINE_TOKEN"]
DATA, EVID = os.environ["DATA_DIR"], os.environ["EVIDENCE_DIR"]
RUN_URL = os.environ.get("RUN_URL", "")
PY = os.environ.get("SANDBOX_PY", sys.executable)
TIMEOUT = int(os.environ.get("SANDBOX_TIMEOUT", "1200"))
SBX = "/srv/sbx"   # world-readable inputs and per-run work folders for the sandbox user

def api(method, path, body=None):
    h = {"authorization": f"Bearer {TOKEN}", "content-type": "application/json", "user-agent": "invention-os-compute-lab/1.0"}  # Cloudflare refuses the default Python agent (error 1010)
    if os.environ.get("CF_ACCESS_CLIENT_ID"):
        h["CF-Access-Client-Id"] = os.environ["CF_ACCESS_CLIENT_ID"]; h["CF-Access-Client-Secret"] = os.environ["CF_ACCESS_CLIENT_SECRET"]
    req = urllib.request.Request(ENGINE + path, method=method, headers=h, data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=300) as r: return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"error": e.read().decode()[:500], "status": e.code}

def log(*a):
    print(*a, flush=True)

MAN = json.load(open(os.path.join(DATA, "manifest.json")))
DATA_SHA = hashlib.sha256(open(os.path.join(DATA, "manifest.json"), "rb").read()).hexdigest()

def stage(split):
    """Copies the split's photos to a flat folder with random names; returns (list file, items in list order)."""
    items = list(MAN["splits"][split]["items"])
    d = os.path.join(SBX, "in", split); os.makedirs(d, exist_ok=True)
    rng = random.Random(f"stage:{split}:{os.environ.get('GITHUB_RUN_ID', '0')}")
    names = [f"{rng.getrandbits(64):016x}.jpg" for _ in items]
    order = list(range(len(items))); rng.shuffle(order)
    paths = []
    for i in order:
        p = os.path.join(d, names[i]); shutil.copyfile(os.path.join(DATA, items[i]["file"]), p); paths.append(p)
    lst = os.path.join(SBX, "in", f"{split}.txt"); open(lst, "w").write("\n".join(paths))
    return lst, [items[i] for i in order]

STAGED = {s: stage(s) for s in ("dev", "test")}

def env_info():
    v = subprocess.run([PY, "-c", "import torch,transformers,numpy,sys;print(sys.version.split()[0],torch.__version__,transformers.__version__,numpy.__version__)"], capture_output=True, text=True).stdout.split()
    return {"python": v[0] if v else None, "torch": v[1] if len(v) > 1 else None, "transformers": v[2] if len(v) > 2 else None, "numpy": v[3] if len(v) > 3 else None,
            "cpu": platform.processor() or platform.machine(), "cores": os.cpu_count(), "runner": RUN_URL}
ENV = env_info()

def sandbox(code, split, tag):
    """Runs one method version in the sandbox. Returns (status, embeddings or None, stdout+stderr, seconds)."""
    work = os.path.join(SBX, "work", tag); subprocess.run(["sudo", "rm", "-rf", work]); os.makedirs(work)
    open(os.path.join(work, "method.py"), "w").write(code); shutil.copy(os.path.join(HERE, "sandbox_shim.py"), work)
    subprocess.run(["sudo", "chown", "-R", "sbx:sbx", work], check=True)
    lst, _ = STAGED[split]; out = os.path.join(work, "emb.npy")
    cmd = ["sudo", "unshare", "--net", "--", "sudo", "-u", "sbx", "env", "-i", f"PATH={os.path.dirname(PY)}:/usr/bin:/bin", f"HOME={work}",
           "HF_HUB_OFFLINE=1", "TRANSFORMERS_OFFLINE=1", "HF_DATASETS_OFFLINE=1", "OMP_NUM_THREADS=4", "PYTHONDONTWRITEBYTECODE=1",
           "timeout", "--kill-after=10", str(TIMEOUT), PY, os.path.join(work, "sandbox_shim.py"), os.path.join(work, "method.py"), lst, out]
    t0 = time.time(); p = subprocess.run(cmd, cwd=work, capture_output=True, text=True); secs = round(time.time() - t0, 1)
    text = (p.stdout + "\n" + p.stderr)[-20000:]
    open(os.path.join(EVID, f"{tag}.log"), "w").write(f"$ exit {p.returncode} after {secs}s\n{text}")
    if p.returncode in (124, 137): return "timeout", None, text, secs
    if p.returncode != 0 or not os.path.exists(out): return "error", None, text, secs
    E = np.load(out)
    if E.shape[0] != len(STAGED[split][1]): return "error", None, text + f"\nembeddings rows {E.shape[0]} != images {len(STAGED[split][1])}", secs
    return "ok", E, text, secs

def measure(code, split, tag):
    status, E, text, secs = sandbox(code, split, tag)
    metrics = evaluate(E, STAGED[split][1]) if status == "ok" else None
    return status, metrics, text, secs

BASE = {name: open(os.path.join(HERE, "baselines", f"{name}.py")).read() for name in ("color_histogram",)}
def baselines(split):
    out = {}
    for name, c in BASE.items():
        s, m, t, _ = measure(c, split, f"baseline-{name}-{split}")
        if s == "ok": out[name] = m
        else: log(f"baseline {name} failed on {split}:\n{t[-2000:]}")
    return out

def sha(s): return hashlib.sha256(s.encode()).hexdigest()

def run_job(job, base_dev, base_test):
    ex = job["id"]; pr = job["preregistered"]; metric = pr["metric"]
    log(f"\n=== {ex}: {job['hypothesis']}\n    pre-registered: {pr['rule']}")
    code, it, history = job["code"], job["iteration"], []
    if not job["already_ran"]:
        while True:
            open(os.path.join(EVID, f"{ex}-v{it}.py"), "w").write(code)
            status, m, text, secs = measure(code, "dev", f"{ex}-v{it}-dev")
            log(f"  v{it} dev: {status}" + (f" {metric}={m[metric]:.3f} top5={m['top5']:.3f} ({secs}s)" if m else f" ({secs}s): {text.strip().splitlines()[-1][:200] if text.strip() else ''}"))
            history.append({"iteration": it, "status": status, "metrics": m, "seconds": secs})
            r = api("POST", f"/api/compute/{ex}/iteration", {"iteration": it, "status": status, "code_sha256": sha(code), "metrics": m,
                    "baselines": base_dev if it == job["iteration"] else None, "error_tail": text[-4000:] if status != "ok" else "",
                    "log_tail": text[-2000:], "seconds": secs, "env": ENV, "data_sha256": DATA_SHA, "run_url": RUN_URL})
            if r.get("error"): log("  engine refused:", r); return
            if r.get("done"): log(f"  loop stopped: {r.get('reason')}"); break
            code, it = r["code"], r["iteration"]
            if sha(code) != r["code_sha256"]: log("  code hash mismatch from engine"); return
        q = [j for j in api("GET", "/api/compute/queue") if j["id"] == ex]
        job = q[0] if q else job
    bi, bc = job.get("best_iteration"), job.get("best_code")
    if bi is None or not bc:
        api("POST", f"/api/compute/{ex}/final", {"iteration": it, "status": "error", "code_sha256": sha(code), "reason": "no version ran successfully on the development split", "run_url": RUN_URL, "env": ENV, "data_sha256": DATA_SHA})
        log("  no working version: reported as an implementation failure"); return
    status, m, text, secs = measure(bc, "test", f"{ex}-v{bi}-test")
    log(f"  FINAL v{bi} test: {status}" + (f" {metric}={m[metric]:.3f} (95% CI {m['ci95'][metric][0]:.3f}-{m['ci95'][metric][1]:.3f}) top5={m['top5']:.3f}" if m else ""))
    r = api("POST", f"/api/compute/{ex}/final", {"iteration": bi, "status": status, "code_sha256": sha(bc), "metrics": m, "baselines": base_test,
            "error_tail": text[-4000:] if status != "ok" else "", "log_tail": text[-2000:], "seconds": secs, "env": ENV, "data_sha256": DATA_SHA, "run_url": RUN_URL})
    log("  engine verdict:", json.dumps(r))
    json.dump({"experiment": ex, "preregistered": pr, "development": history, "final": {"iteration": bi, "status": status, "metrics": m, "baselines": base_test}, "verdict": r,
               "data_sha256": DATA_SHA, "env": ENV}, open(os.path.join(EVID, f"{ex}-result.json"), "w"), indent=1)

PLAN_FAILED = []

def main():
    os.makedirs(EVID, exist_ok=True)
    if os.environ.get("PLAN", "1") == "1":
        plan = api("POST", "/api/compute/plan", {"limit": int(os.environ.get("PLAN_LIMIT", "1"))})
        log("planning:", json.dumps(plan)[:3000])
        if isinstance(plan, dict) and plan.get("error"): PLAN_FAILED.append(plan)
        for p in plan if isinstance(plan, list) else []:
            if p.get("error"): PLAN_FAILED.append(p)
    jobs = api("GET", "/api/compute/queue")
    if isinstance(jobs, dict): log("queue error", jobs); sys.exit(1)
    log(f"{len(jobs)} compute experiment(s); data {MAN['benchmark']} sha256 {DATA_SHA[:16]}; env {ENV}")
    if not jobs:
        if PLAN_FAILED: log("planning failed and nothing is queued"); sys.exit(1)
        return
    base_dev, base_test = baselines("dev"), baselines("test")
    log("baselines dev:", {k: round(v["top1"], 3) for k, v in base_dev.items()}, "test:", {k: round(v["top1"], 3) for k, v in base_test.items()})
    json.dump({"dev": base_dev, "test": base_test}, open(os.path.join(EVID, "baselines.json"), "w"), indent=1)
    for job in jobs: run_job(job, base_dev, base_test)

if __name__ == "__main__":
    main()
