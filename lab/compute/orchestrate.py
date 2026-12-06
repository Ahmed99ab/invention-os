"""Compute lab runner (trusted, domain-independent). Pulls compute experiments from the engine, runs each version of
the engine-written method inside the sandbox, scores it with the benchmark plug-in's trusted evaluator, and reports.
Writes every log, code version and result to EVIDENCE_DIR for the run's artifact.

Benchmarks are plug-ins in lab/benchmarks/<id>/: benchmark.json (task, metrics with their direction, interface),
plugin.py (stage a split without labels; evaluate an output against the hidden truth), shim.py (runs inside the
sandbox), baselines/*.py, setup.sh (data). Nothing in this file knows what a benchmark is about.

The sandbox: a separate Unix user (no access to this process's environment or files), a fresh network namespace
with no interfaces (no network at all), an empty environment, a time limit, and inputs without labels. Truth exists
only in this process's memory.
Env: ENGINE_URL, ENGINE_TOKEN, CF_ACCESS_CLIENT_ID/SECRET, DATA_ROOT, EVIDENCE_DIR, RUN_URL, SANDBOX_PY."""
import hashlib, importlib.util, json, os, platform, re, shutil, subprocess, sys, time, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGINS = os.path.join(os.path.dirname(HERE), "benchmarks")
ENGINE, TOKEN = os.environ["ENGINE_URL"], os.environ["ENGINE_TOKEN"]
DATA_ROOT, EVID = os.environ["DATA_ROOT"], os.environ["EVIDENCE_DIR"]
RUN_URL = os.environ.get("RUN_URL", "")
PY = os.environ.get("SANDBOX_PY", sys.executable)
SBX = "/srv/sbx"   # world-readable inputs and per-run work folders for the sandbox user

def api(method, path, body=None):
    h = {"authorization": f"Bearer {TOKEN}", "content-type": "application/json", "user-agent": "invention-os-compute-lab/1.0"}  # Cloudflare refuses the default Python agent (error 1010)
    if os.environ.get("CF_ACCESS_CLIENT_ID"):
        h["CF-Access-Client-Id"] = os.environ["CF_ACCESS_CLIENT_ID"]; h["CF-Access-Client-Secret"] = os.environ["CF_ACCESS_CLIENT_SECRET"]
    # A 5xx is retried twice (10 s, 20 s): a backup's D1 export makes the database unavailable for about 20 seconds.
    for i in range(3):
        if i: time.sleep(10 * i)
        req = urllib.request.Request(ENGINE + path, method=method, headers=h, data=json.dumps(body).encode() if body is not None else None)
        try:
            with urllib.request.urlopen(req, timeout=300) as r: return json.loads(r.read())
        except urllib.error.HTTPError as e:
            err = {"error": e.read().decode()[:500], "status": e.code}
            if e.code < 500: return err
    return err

def log(*a):
    print(*a, flush=True)

def sha(s): return hashlib.sha256(s.encode()).hexdigest()

def manifests():
    """Every plug-in's benchmark.json, as registered with the engine."""
    out = []
    for d in sorted(os.listdir(PLUGINS)):
        p = os.path.join(PLUGINS, d, "benchmark.json")
        if os.path.exists(p): out.append(json.load(open(p)))
    return out

class Bench:
    """A loaded plug-in with its data, staged splits and baseline results (loaded on first use)."""
    _cache = {}
    @classmethod
    def get(cls, bid, plugin=None):
        if bid not in cls._cache: cls._cache[bid] = Bench(bid, plugin or bid)
        return cls._cache[bid]
    def __init__(self, bid, plugin):
        """bid names the data (bench/<bid>); plugin the code that runs it (the template, for an engine-designed study)."""
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,60}", bid) or not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,60}", plugin): raise ValueError(f"bad benchmark id {bid}")
        self.id, self.dir = bid, os.path.join(PLUGINS, plugin)
        if not os.path.isdir(self.dir): raise ValueError(f"unknown benchmark plug-in {plugin}")
        self.meta = json.load(open(os.path.join(self.dir, "benchmark.json")))
        spec = importlib.util.spec_from_file_location(f"plugin_{plugin.replace('-', '_')}", os.path.join(self.dir, "plugin.py"))
        sys.path.insert(0, self.dir); self.mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(self.mod); sys.path.pop(0)
        self.data = os.path.join(DATA_ROOT, bid)
        raw = open(os.path.join(self.data, "manifest.json"), "rb").read()
        self.man, self.data_sha = json.loads(raw), hashlib.sha256(raw).hexdigest()
        self.timeout = int(self.meta.get("sandbox_timeout", 1200))
        self.staged = {s: self.mod.stage(self.man, self.data, s, os.path.join(SBX, "in", bid), os.environ.get("GITHUB_RUN_ID") or os.environ.get("CIRCLE_BUILD_NUM", "0")) for s in ("dev", "test")}
        self.base = {"dev": self.baselines("dev"), "test": self.baselines("test")}
        json.dump(self.base, open(os.path.join(EVID, f"baselines-{bid}.json"), "w"), indent=1)
        p = self.meta["primary"]
        log(f"benchmark {bid}: data sha256 {self.data_sha[:16]}; baselines {p} dev", {k: round(v[p], 4) for k, v in self.base["dev"].items()}, "test", {k: round(v[p], 4) for k, v in self.base["test"].items()})

    def sandbox(self, code, split, tag):
        """Runs one method version in the sandbox. Returns (status, output path or None, stdout+stderr, seconds)."""
        work = os.path.join(SBX, "work", tag); subprocess.run(["sudo", "rm", "-rf", work]); os.makedirs(work)
        open(os.path.join(work, "method.py"), "w").write(code); shutil.copy(os.path.join(self.dir, "shim.py"), work)
        subprocess.run(["sudo", "chown", "-R", "sbx:sbx", work], check=True)
        inp, _ = self.staged[split]; out = os.path.join(work, "output.npy")
        cmd = ["sudo", "unshare", "--net", "--", "sudo", "-u", "sbx", "env", "-i", f"PATH={os.path.dirname(PY)}:/usr/bin:/bin", f"HOME={work}",
               "HF_HUB_OFFLINE=1", "TRANSFORMERS_OFFLINE=1", "HF_DATASETS_OFFLINE=1", "OMP_NUM_THREADS=4", "PYTHONDONTWRITEBYTECODE=1",
               "timeout", "--kill-after=10", str(self.timeout), PY, os.path.join(work, "shim.py"), os.path.join(work, "method.py"), inp, out]
        t0 = time.time(); p = subprocess.run(cmd, cwd=work, capture_output=True, text=True); secs = round(time.time() - t0, 1)
        text = (p.stdout + "\n" + p.stderr)[-20000:]
        open(os.path.join(EVID, f"{tag}.log"), "w").write(f"$ exit {p.returncode} after {secs}s\n{text}")
        if p.returncode in (124, 137): return "timeout", None, text, secs
        if p.returncode != 0 or not os.path.exists(out): return "error", None, text, secs
        return "ok", out, text, secs

    def measure(self, code, split, tag):
        status, out, text, secs = self.sandbox(code, split, tag)
        if status != "ok": return status, None, text, secs
        try: return "ok", self.mod.evaluate(out, self.staged[split][1]), text, secs
        except Exception as e: return "error", None, text + f"\nevaluator refused the output: {e}", secs

    def baselines(self, split):
        out = {}
        for f in sorted(os.listdir(os.path.join(self.dir, "baselines"))):
            if not f.endswith(".py"): continue
            name = f[:-3]; s, m, t, _ = self.measure(open(os.path.join(self.dir, "baselines", f)).read(), split, f"baseline-{self.id}-{name}-{split}")
            if s == "ok": out[name] = m
            else: log(f"baseline {name} failed on {split}:\n{t[-2000:]}")
        return out

def tool_registry():
    """The scientific tool registry, and which of its Python tools actually import inside the sandbox right now."""
    p = os.path.join(os.path.dirname(PLUGINS), "tools", "registry.json")
    if not os.path.exists(p): return [], {}
    reg = json.load(open(p)).get("tools", []); avail = {}
    for t in reg:
        mod = t.get("python_import")
        if not mod or not mod.replace("_", "").isalnum(): continue
        cmd = ["sudo", "unshare", "--net", "--", "sudo", "-u", "sbx", "env", "-i", f"PATH={os.path.dirname(PY)}:/usr/bin:/bin", "HOME=/tmp", "HF_HUB_OFFLINE=1",
               "timeout", "120", PY, "-c", f"import {mod}"]
        avail[t["id"]] = subprocess.run(cmd, capture_output=True, text=True).returncode == 0
    return reg, avail

def sandbox_import(mod):
    cmd = ["sudo", "unshare", "--net", "--", "sudo", "-u", "sbx", "env", "-i", f"PATH={os.path.dirname(PY)}:/usr/bin:/bin", "HOME=/tmp", "HF_HUB_OFFLINE=1",
           "timeout", "120", PY, "-c", f"import {mod}"]
    p = subprocess.run(cmd, capture_output=True, text=True)
    return p.returncode == 0, (p.stderr or "").strip().splitlines()[-1:] or [""]

def acquire_tools():
    """Capability acquisition (src/compute/acquire.ts): installs the engine's vetted packages at exact versions, wheels
    only (no package code runs at install), with an empty environment (no secrets), constrained to the versions
    already installed (nothing else changes), then imports each inside the sandbox and reports the result."""
    plan = api("POST", "/api/compute/acquisitions/plan", {})
    if not isinstance(plan, dict) or plan.get("error"): log("acquisition plan unavailable:", plan); return
    log("capability acquisition:", json.dumps(plan)[:1500])
    pip = [os.path.join(os.path.dirname(PY), "pip")]
    clean = ["env", "-i", f"PATH={os.path.dirname(PY)}:/usr/bin:/bin", "HOME=/tmp", "PIP_NO_INPUT=1", "PIP_DISABLE_PIP_VERSION_CHECK=1"]
    for a in plan.get("install", []):
        if a.get("kind", "package") in ("model", "dataset"):
            fetch_hf(a); continue
        pkg, ver, mod = a["package"], a["version"], a["module"]
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,60}", pkg) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+!-]{0,40}", ver) or not re.fullmatch(r"[A-Za-z_]\w{0,60}", mod):
            log(f"  refused malformed plan entry {a}"); continue
        before = set(subprocess.run(clean + pip + ["freeze"], capture_output=True, text=True).stdout.split())
        cons = os.path.join(EVID, "constraints.txt"); open(cons, "w").write("\n".join(sorted(x for x in before if "==" in x)))
        t0 = time.time()
        p = subprocess.run(clean + pip + ["install", "-q", "--only-binary=:all:", "--no-cache-dir", "-c", cons, f"{pkg}=={ver}"], capture_output=True, text=True, timeout=900)
        after = set(subprocess.run(clean + pip + ["freeze"], capture_output=True, text=True).stdout.split())
        added = sorted(after - before)
        subprocess.run(["sudo", "chmod", "-R", "a+rX", os.path.dirname(os.path.dirname(PY))])
        ok_imp, err = sandbox_import(mod) if p.returncode == 0 else (False, [p.stderr.strip()[-400:]])
        log(f"  {pkg}=={ver}: install {'ok' if p.returncode == 0 else 'FAILED'} in {round(time.time() - t0)}s, added {added[:12]}, sandbox import {'ok' if ok_imp else 'FAILED ' + err[0][:200]}")
        open(os.path.join(EVID, f"acquire-{pkg}.txt"), "w").write(f"{pkg}=={ver}\nexit {p.returncode}\nadded {added}\n{p.stdout[-4000:]}\n{p.stderr[-4000:]}")
        if a.get("trial") or not ok_imp:
            api("POST", f"/api/compute/acquisitions/{a['id']}/trial", {"ok": p.returncode == 0, "import_ok": ok_imp, "installed": added,
                "error": None if ok_imp else (err[0] if p.returncode == 0 else p.stderr.strip()[-400:]), "run_url": RUN_URL})

SAFETENSORS_CHECK = """
import json, os, struct, sys
root = sys.argv[1]; n = 0
for dp, _, fs in os.walk(root):
    for f in fs:
        p = os.path.join(dp, f)
        if f.endswith('.safetensors'):
            with open(p, 'rb') as h:
                k = struct.unpack('<Q', h.read(8))[0]; head = json.loads(h.read(k))
            n += len([x for x in head if x != '__metadata__'])
        else:
            open(p, 'rb').read(64)
print('ok', n, 'tensors')
"""

def fetch_hf(a):
    """A Hugging Face model or dataset: only the vetted files (safetensors, ONNX, plain data), from the pinned commit,
    each checked against its published SHA-256 (or size), into /models/hf/<id>; then read inside the sandbox."""
    rid, sha, kind = a["package"], a["version"], a["kind"]
    if not re.fullmatch(r"[A-Za-z0-9][\w.-]{0,40}/[A-Za-z0-9][\w.-]{0,80}", rid) or not re.fullmatch(r"[0-9a-f]{40}", sha): log(f"  refused malformed {a}"); return
    dest = f"/models/hf/{rid.replace('/', '__')}"; ok, err, got = True, None, []
    subprocess.run(["sudo", "mkdir", "-p", dest]); subprocess.run(["sudo", "chown", "-R", f"{os.getuid()}", dest])
    t0 = time.time()
    for f in a.get("files", []):
        path = f["path"]
        if path.startswith("/") or ".." in path.split("/") or not re.fullmatch(r"[\w./-]{1,200}", path): ok, err = False, f"unsafe path {path}"; break
        out = os.path.join(dest, path); os.makedirs(os.path.dirname(out), exist_ok=True)
        url = f"https://huggingface.co/{'datasets/' if kind == 'dataset' else ''}{rid}/resolve/{sha}/{urllib.parse.quote(path)}"
        try:
            h = hashlib.sha256(); size = 0
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "invention-os-lab/1.0"}), timeout=600) as r, open(out, "wb") as w:
                for b in iter(lambda: r.read(1 << 20), b""): h.update(b); size += len(b); w.write(b)
            if f.get("sha256") and h.hexdigest() != f["sha256"]: ok, err = False, f"{path}: SHA-256 mismatch"; break
            if f.get("size") and size != int(f["size"]): ok, err = False, f"{path}: size {size} != {f['size']}"; break
            got.append(f"{path} sha256:{h.hexdigest()[:16]} {size}")
        except Exception as e: ok, err = False, f"{path}: {type(e).__name__}: {e}"[:300]; break
    subprocess.run(["sudo", "chmod", "-R", "a+rX", dest])
    load = None
    if ok:
        open(os.path.join(EVID, "hf_check.py"), "w").write(SAFETENSORS_CHECK)
        cmd = ["sudo", "unshare", "--net", "--", "sudo", "-u", "sbx", "env", "-i", f"PATH={os.path.dirname(PY)}:/usr/bin:/bin", "HOME=/tmp", "timeout", "300", PY, "-c", SAFETENSORS_CHECK, dest]
        p = subprocess.run(cmd, capture_output=True, text=True); load = (p.stdout + p.stderr).strip()[-300:]
        if p.returncode != 0: ok, err = False, f"sandbox could not read the files: {load}"
    else: subprocess.run(["sudo", "rm", "-rf", dest])
    log(f"  {kind} {rid}@{sha[:12]}: {'ok' if ok else 'FAILED: ' + str(err)} ({len(got)} file(s), {round(time.time() - t0)}s){' ' + load if load else ''}")
    open(os.path.join(EVID, f"acquire-{rid.replace('/', '__')}.txt"), "w").write("\n".join(got) + f"\n{err or ''}\n{load or ''}")
    if a.get("trial") or not ok:
        api("POST", f"/api/compute/acquisitions/{a['id']}/trial", {"ok": ok, "import_ok": ok, "installed": got, "error": err, "run_url": RUN_URL})

def env_info():
    v = subprocess.run([PY, "-c", "import sys,numpy;import importlib.metadata as m\nprint(sys.version.split()[0],numpy.__version__,*(m.version(p) if p in {d.metadata['Name'].lower() for d in m.distributions()} else '-' for p in ('torch','transformers')))"], capture_output=True, text=True).stdout.split()
    return {"python": v[0] if v else None, "numpy": v[1] if len(v) > 1 else None, "torch": v[2] if len(v) > 2 else None, "transformers": v[3] if len(v) > 3 else None,
            "cpu": platform.processor() or platform.machine(), "cores": os.cpu_count(), "runner": RUN_URL}
ENV = None

def fmt(m, metric):
    return f"{metric}={m[metric]:.4f}" + (f" (95% CI {m['ci95'][metric][0]:.4f}-{m['ci95'][metric][1]:.4f})" if m.get("ci95", {}).get(metric) else "")

def prepare_study(job):
    """Builds an engine-designed study's data with its template's prepare.py (on the runner, with network, outside the
    sandbox) and tells the engine whether it worked. Returns True when the data is there."""
    st, bid = job["study"], job["benchmark"]; out = os.path.join(DATA_ROOT, bid)
    if os.path.exists(os.path.join(out, "manifest.json")): return True
    spec = os.path.join(EVID, f"study-{bid}.json"); json.dump(st, open(spec, "w"), indent=1)
    log(f"\n=== preparing study {bid}: {st['cell_type']} cells, dev {st['dev']['gse']}, test {st['test']['gse']}")
    t0 = time.time()
    p = subprocess.run([PY, os.path.join(PLUGINS, job["plugin"], "prepare.py"), out, spec], capture_output=True, text=True, timeout=3600)
    text = (p.stdout + "\n" + p.stderr)[-20000:]; open(os.path.join(EVID, f"study-{bid}.log"), "w").write(text)
    ok = p.returncode == 0 and os.path.exists(os.path.join(out, "manifest.json"))
    summary = None
    if ok:
        man = json.load(open(os.path.join(out, "manifest.json")))
        summary = {k: {kk: vv for kk, vv in v.items() if kk not in ("labels", "sample_of_cell")} for k, v in man["splits"].items()}
    else: shutil.rmtree(out, ignore_errors=True)
    err = next((l for l in reversed(text.strip().splitlines()) if l.strip()), "no output")[:400] if not ok else None
    log(f"  study {bid}: {'built' if ok else 'unusable: ' + err} ({round(time.time() - t0)}s)")
    api("POST", f"/api/compute/studies/{bid}/prepared", {"ok": ok, "summary": summary, "error": err, "run_url": RUN_URL})
    return ok

def run_job(job):
    ex = job["id"]; pr = job["preregistered"]; metric = pr["metric"]
    if job.get("study") and not prepare_study(job): return
    b = Bench.get(job["benchmark"], job.get("plugin"))
    log(f"\n=== {ex} [{b.id}]: {job['hypothesis']}\n    pre-registered: {pr['rule']}")
    code, it, history = job["code"], job["iteration"], []
    common = {"env": ENV, "data_sha256": b.data_sha, "run_url": RUN_URL}
    if not job["already_ran"]:
        while True:
            open(os.path.join(EVID, f"{ex}-v{it}.py"), "w").write(code)
            status, m, text, secs = b.measure(code, "dev", f"{ex}-v{it}-dev")
            log(f"  v{it} dev: {status}" + (f" {fmt(m, metric)} ({secs}s)" if m else f" ({secs}s): {text.strip().splitlines()[-1][:200] if text.strip() else ''}"))
            history.append({"iteration": it, "status": status, "metrics": m, "seconds": secs})
            r = api("POST", f"/api/compute/{ex}/iteration", {"iteration": it, "status": status, "code_sha256": sha(code), "metrics": m,
                    "baselines": b.base["dev"] if it == job["iteration"] else None, "error_tail": text[-4000:] if status != "ok" else "",
                    "log_tail": text[-2000:], "seconds": secs, **common})
            if r.get("error"): log("  engine refused:", r); return
            if r.get("done"): log(f"  loop stopped: {r.get('reason')}"); break
            code, it = r["code"], r["iteration"]
            if sha(code) != r["code_sha256"]: log("  code hash mismatch from engine"); return
        q = [j for j in api("GET", "/api/compute/queue") if j["id"] == ex]
        job = q[0] if q else job
    bi, bc = job.get("best_iteration"), job.get("best_code")
    if bi is None or not bc:
        api("POST", f"/api/compute/{ex}/final", {"iteration": it, "status": "error", "code_sha256": sha(code), "reason": "no version ran successfully on the development split", **common})
        log("  no working version: reported as an implementation failure"); return
    status, m, text, secs = b.measure(bc, "test", f"{ex}-v{bi}-test")
    log(f"  FINAL v{bi} test: {status}" + (f" {fmt(m, metric)}" if m else ""))
    r = api("POST", f"/api/compute/{ex}/final", {"iteration": bi, "status": status, "code_sha256": sha(bc), "metrics": m, "baselines": b.base["test"],
            "error_tail": text[-4000:] if status != "ok" else "", "log_tail": text[-2000:], "seconds": secs, **common})
    log("  engine verdict:", json.dumps(r))
    json.dump({"experiment": ex, "benchmark": b.id, "preregistered": pr, "development": history, "final": {"iteration": bi, "status": status, "metrics": m, "baselines": b.base["test"]},
               "verdict": r, "data_sha256": b.data_sha, "env": ENV}, open(os.path.join(EVID, f"{ex}-result.json"), "w"), indent=1)

def main():
    global ENV
    os.makedirs(EVID, exist_ok=True)
    acquire_tools()
    tools, avail = tool_registry()
    log("tools importable in the sandbox:", json.dumps(avail))
    reg = api("POST", "/api/compute/benchmarks", {"benchmarks": manifests(), "tools": tools, "tools_available": avail})
    log("registered benchmark plug-ins:", json.dumps(reg)[:500])
    if reg.get("error"): sys.exit(1)
    plan_failed = []
    if os.environ.get("PLAN", "1") == "1":
        plan = api("POST", "/api/compute/plan", {"limit": int(os.environ.get("PLAN_LIMIT", "1"))})
        log("planning:", json.dumps(plan)[:3000])
        if isinstance(plan, dict) and plan.get("error"): plan_failed.append(plan)
        for p in plan if isinstance(plan, list) else []:
            if p.get("error"): plan_failed.append(p)
    jobs = api("GET", "/api/compute/queue")
    if isinstance(jobs, dict): log("queue error", jobs); sys.exit(1)
    only = os.environ.get("ONLY_BENCHMARK")
    if only: jobs = [j for j in jobs if j["benchmark"] == only]
    ENV = env_info()
    log(f"{len(jobs)} compute experiment(s): {[j['benchmark'] for j in jobs]}; env {ENV}")
    if not jobs:
        if plan_failed: log("planning failed and nothing is queued"); sys.exit(1)
        return
    t0, budget = time.time(), float(os.environ.get("RUN_DEADLINE_MIN", "0") or 0)
    for job in jobs:
        # A provider with a short job limit sets a time budget; jobs not started in time stay queued for the next run.
        if budget and time.time() - t0 > budget * 60:
            log(f"time budget of {budget:g} min reached; {len(jobs) - jobs.index(job)} experiment(s) wait for the next run"); break
        try: run_job(job)
        except Exception as e: log(f"  {job['id']} could not run: {type(e).__name__}: {e}")

if __name__ == "__main__":
    main()
