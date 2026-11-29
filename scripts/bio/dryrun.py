"""Dry run of a compute-lab plug-in without the engine: stage both splits and score the trusted baselines with the
plug-in's own evaluator. Shows the data pipeline works and what a method has to beat. Usage: dryrun.py PLUGIN_DIR DATA_DIR"""
import importlib.util, json, os, subprocess, sys, tempfile
pdir, data = sys.argv[1], sys.argv[2]
sys.path.insert(0, pdir)
spec = importlib.util.spec_from_file_location("plugin", os.path.join(pdir, "plugin.py")); plugin = importlib.util.module_from_spec(spec); spec.loader.exec_module(plugin)
man = json.load(open(os.path.join(data, "manifest.json")))
print(json.dumps({k: {kk: vv for kk, vv in v.items() if kk not in ("labels", "sample_of_cell")} for k, v in man["splits"].items()}, indent=1))
work = tempfile.mkdtemp()
for split in ("dev", "test"):
    path, truth = plugin.stage(man, data, split, os.path.join(work, "in"), "dry")
    for f in sorted(x for x in os.listdir(os.path.join(pdir, "baselines")) if x.endswith(".py")):
        out = os.path.join(work, f"{split}-{f}.npy")
        r = subprocess.run([sys.executable, os.path.join(pdir, "shim.py"), os.path.join(pdir, "baselines", f), path, out], capture_output=True, text=True)
        if r.returncode: print(split, f, "FAILED", r.stderr[-800:]); continue
        m = plugin.evaluate(out, truth)
        print(f"{split:4} {f:18} auroc {m['auroc']:.3f} (95% CI {m['ci95']['auroc'][0]:.3f}-{m['ci95']['auroc'][1]:.3f}) sample_auroc {m['sample_auroc']:.2f}  {m['sample']}")
