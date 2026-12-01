"""Branch A4 (docs/TASTE_MODEL_PLAN.md §8, pre-registered rule there): does the AST audio
block improve the live "What's here?" ranking on cross-artist held-out albums?

Inputs (gitignored): lab/data/ranker-topk.jsonl + ranker-histories.json
(apps/web/scripts/eval-ranker.ts --dump), and audio-ast-a4.f32 for audio-subset-a4.json.

  python -I lab/audio/a4_rerank.py --prepare     # writes lab/data/audio-subset-a4.json (albums to fetch)
  python -I lab/audio/a4_rerank.py               # scores, writes lab/runs/a4-rerank-<date>.json
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
K = 20
GRID = [0.0, 0.05, 0.1, 0.2, 0.4]


def load_groups():
    return [json.loads(l) for l in (DATA / "ranker-topk.jsonl").open(encoding="utf-8")]


def prepare() -> None:
    groups = load_groups()
    hists = json.loads((DATA / "ranker-histories.json").read_text(encoding="utf-8"))
    out: dict[str, dict] = {}
    for g in groups:
        for c in g["cands"]:
            if c.get("title") and c.get("artist"):
                out.setdefault(c["id"], {"id": c["id"], "artist": c["artist"], "title": c["title"], "breaking": False})
    for h in hists.values():
        for a in h:
            out.setdefault(a["id"], {"id": a["id"], "artist": a["artist"], "title": a["title"], "breaking": False})
    (DATA / "audio-subset-a4.json").write_text(json.dumps(list(out.values()), ensure_ascii=False), encoding="utf-8")
    print(f"audio-subset-a4: {len(out)} albums ({len(groups)} groups, {len(hists)} users)")


def rank_of(scores: np.ndarray, p: int) -> float:
    return 1 + float((scores > scores[p]).sum()) + float((scores == scores[p]).sum() - 1) / 2


def main() -> None:
    import sys as _sys

    _sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--prepare", action="store_true")
    args = ap.parse_args()
    if args.prepare:
        prepare()
        return
    groups = load_groups()
    hists = json.loads((DATA / "ranker-histories.json").read_text(encoding="utf-8"))
    sub = json.loads((DATA / "audio-subset-a4.json").read_text(encoding="utf-8"))
    V = np.fromfile(DATA / "audio-ast-a4.f32", dtype=np.float32).reshape(len(sub), -1)
    M = np.fromfile(DATA / "audio-ast-a4.mask", dtype=np.uint8).astype(bool)
    vec = {q["id"]: V[i] for i, q in enumerate(sub) if M[i]}
    print(f"audio for {len(vec)}/{len(sub)} albums")

    rows = []
    for g in groups:
        hist = [a for a in hists.get(g["user"], []) if a["id"] != g["heldOut"] and a["id"] in vec]
        if not hist:
            continue
        prof = np.mean([vec[a["id"]] for a in hist], axis=0)
        prof /= np.linalg.norm(prof) + 1e-9
        nearby = np.array([c["nearby"] for c in g["cands"]])
        aff = np.array([float(vec[c["id"]] @ prof) if c["id"] in vec else np.nan for c in g["cands"]])
        med = np.nanmedian(aff) if np.isfinite(aff).any() else 0.0
        aff = np.where(np.isfinite(aff), aff, med)
        z = (aff - aff.mean()) / (aff.std() + 1e-9)
        p = next(i for i, c in enumerate(g["cands"]) if c["pos"])
        rows.append({"cross": g["crossArtist"], "nearby": nearby, "z": z, "p": p,
                     "posAudio": g["heldOut"] in vec, "n": len(g["cands"])})

    def metrics(sel, w):
        rs = [rank_of(r["nearby"] + w * r["z"], r["p"]) for r in sel]
        return np.array([1.0 if x <= K else 0.0 for x in rs]), np.array([1 / np.log2(x + 1) if x <= K else 0.0 for x in rs])

    same = [r for r in rows if not r["cross"]]
    cross = [r for r in rows if r["cross"]]
    tune = {w: float(metrics(same, w)[1].mean()) for w in GRID}
    w = max(GRID, key=lambda x: (tune[x], -x))
    print(f"groups {len(rows)} (cross-artist {len(cross)}; held-out has audio in {sum(r['posAudio'] for r in cross)})")
    print("tuning on same-artist groups, NDCG@20 by w:", {k: round(v, 4) for k, v in tune.items()}, "-> w =", w)
    rb, nb = metrics(cross, 0.0)
    ra, na = metrics(cross, w)
    d = na - nb
    rng = np.random.default_rng(1)
    boots = np.sort([d[rng.integers(0, len(d), len(d))].mean() for _ in range(2000)])
    ci = (float(boots[100]), float(boots[1900]))
    res = {"w": w, "tune": tune, "crossGroups": len(cross), "R20_nearby": float(rb.mean()), "R20_audio": float(ra.mean()),
           "NDCG20_nearby": float(nb.mean()), "NDCG20_audio": float(na.mean()), "dNDCG_ci90": ci,
           "pass": bool(ra.mean() > rb.mean() and ci[0] > 0)}
    # also report any-w on cross for transparency (not the gate)
    res["cross_by_w"] = {x: {"R20": float(metrics(cross, x)[0].mean()), "NDCG20": float(metrics(cross, x)[1].mean())} for x in GRID}
    print(json.dumps(res, indent=1))
    out = ROOT / "runs"
    out.mkdir(exist_ok=True)
    (out / f"a4-rerank-{dt.date.today().isoformat()}.json").write_text(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
