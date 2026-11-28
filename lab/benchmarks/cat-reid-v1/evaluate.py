"""Trusted evaluator (outside the sandbox). Scores embeddings against the hidden identities.
Protocol (lost-and-found): for each identity the first photo is the "lost" report (gallery); every other photo is
a "found" sighting (query) that must be matched to the right lost report among all identities of the split.
Metrics: top-1 and top-5 accuracy, mean reciprocal rank, with 95% bootstrap intervals over identities (seeded)."""
import json, sys
import numpy as np

def evaluate(E, items, seed=7):
    ids = [it["identity"] for it in items]
    first = {}
    for i, k in enumerate(ids): first.setdefault(k, i)
    g_idx = sorted(first.values()); g_ids = [ids[i] for i in g_idx]
    q_idx = [i for i in range(len(ids)) if i not in set(g_idx)]
    En = E / np.maximum(np.linalg.norm(E, axis=1, keepdims=True), 1e-12)
    S = En[q_idx] @ En[g_idx].T                         # cosine similarity, queries x gallery
    order = np.argsort(-S, axis=1)
    truth = np.array([g_ids.index(ids[i]) for i in q_idx])
    rank = np.array([int(np.where(order[r] == truth[r])[0][0]) + 1 for r in range(len(q_idx))])
    q_ident = np.array([ids[i] for i in q_idx])
    def metrics(mask=None):
        r = rank if mask is None else rank[mask]
        return {"top1": float(np.mean(r <= 1)), "top5": float(np.mean(r <= 5)), "mrr": float(np.mean(1.0 / r))}
    m = metrics()
    rng = np.random.default_rng(seed); uniq = np.array(sorted(set(q_ident))); boots = {k: [] for k in m}
    for _ in range(1000):
        pick = rng.choice(uniq, size=len(uniq), replace=True)
        mask = np.concatenate([np.where(q_ident == u)[0] for u in pick])
        b = {"top1": float(np.mean(rank[mask] <= 1)), "top5": float(np.mean(rank[mask] <= 5)), "mrr": float(np.mean(1.0 / rank[mask]))}
        for k in m: boots[k].append(b[k])
    m["ci95"] = {k: [float(np.percentile(v, 2.5)), float(np.percentile(v, 97.5))] for k, v in boots.items()}
    m.update({"queries": len(q_idx), "gallery": len(g_idx), "chance_top1": 1.0 / len(g_idx)})
    return m

if __name__ == "__main__":
    E = np.load(sys.argv[1]); man = json.load(open(sys.argv[2])); split = sys.argv[3]
    print(json.dumps(evaluate(E, man["splits"][split]["items"])))
