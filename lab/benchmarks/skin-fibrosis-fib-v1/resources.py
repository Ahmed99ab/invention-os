"""Prior-knowledge resources for methods that run offline in the sandbox: PROGENy pathway footprints (14 pathways
including TGFb, with weights), CollecTRI transcription-factor regulons (including TEAD1-4 for YAP/TAZ activity and
SMAD2/3/4) and MSigDB hallmark gene sets, fetched through decoupler/OmniPath on the runner and saved as CSV.
Usage: python resources.py OUT_DIR"""
import json, os, sys
import decoupler as dc

out = sys.argv[1]; os.makedirs(out, exist_ok=True)
def save(name, fn):
    df = fn(); df.to_csv(os.path.join(out, f"{name}.csv"), index=False)
    return {"rows": int(len(df)), "columns": list(map(str, df.columns))}
info = {}
op = getattr(dc, "op", None)
if op is not None:   # decoupler >= 2
    info["progeny_human"] = save("progeny_human", lambda: op.progeny(organism="human", top=500))
    info["collectri_human"] = save("collectri_human", lambda: op.collectri(organism="human"))
    info["hallmark_human"] = save("hallmark_human", lambda: op.hallmark(organism="human"))
else:
    info["progeny_human"] = save("progeny_human", lambda: dc.get_progeny(organism="human", top=500))
    info["collectri_human"] = save("collectri_human", lambda: dc.get_collectri(organism="human"))
    info["hallmark_human"] = save("hallmark_human", lambda: dc.get_resource("MSigDB").query("collection == 'hallmark'")[["genesymbol", "geneset"]])
info["decoupler_version"] = dc.__version__
json.dump(info, open(os.path.join(out, "README.json"), "w"), indent=1)
print(json.dumps(info))
