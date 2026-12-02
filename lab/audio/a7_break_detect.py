"""Branch A7 (docs/TASTE_MODEL_PLAN.md §13, pre-registered there): does an album's AST
distance from its artist's other albums detect that it breaks from the artist?

  python -I lab/audio/a7_break_detect.py --prepare        # writes lab/data/audio-subset-sib.json
  (fetch_clips.py --subset audio-subset-sib, embed_audio.py ast --subset audio-subset-sib)
  python -I lab/audio/a7_break_detect.py --prepare-audit   # needs lab/data/audit-siblings.json
  (fetch_clips.py / embed_audio.py with --subset audio-subset-audit)
  python -I lab/audio/a7_break_detect.py                   # scores, writes lab/runs/a7-break-detect-<date>.json

Siblings = other albums/EPs by the same artist (20k design-B sample; for the audit, a
read-only export by apps/web/scripts/export-audit-siblings.ts).
"""
from __future__ import annotations

import argparse
import collections
import datetime as dt
import json
import re
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
CS269 = ROOT.parents[1] / "cs269-certified-labeling"
MAX_SIB = 5


def jl(p: Path):
    return [json.loads(l) for l in p.open(encoding="utf-8") if l.strip()]


def status(i: str):
    p = DATA / "audio-index" / f"{i}.json"
    return json.loads(p.read_text(encoding="utf-8"))["status"] if p.exists() else None


def prepare() -> None:
    rows = jl(DATA / "encoder-sample.jsonl")
    texts = {t["id"]: t for t in jl(DATA / "encoder-texts.jsonl")}
    sub = json.loads((DATA / "audio-subset.json").read_text(encoding="utf-8"))
    have = {q["id"] for q in sub if status(q["id"]) == "ok"}
    in_sub = {q["id"] for q in sub}
    by_art = collections.defaultdict(list)
    for r in rows:
        by_art[r["artist"]].append(r["id"])
    arts = {r["artist"] for r in rows if r["id"] in have}
    out = []
    for a in sorted(arts):
        new = [i for i in by_art[a] if i not in in_sub and texts.get(i, {}).get("title")][:MAX_SIB]
        out += [{"id": i, "artist": texts[i]["artist"], "title": texts[i]["title"], "breaking": False} for i in new]
    (DATA / "audio-subset-sib.json").write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    print(f"audio-subset-sib: {len(out)} sibling albums for {len(arts)} artists")


def prepare_audit() -> None:
    sib = json.loads((DATA / "audit-siblings.json").read_text(encoding="utf-8"))
    out, seen = [], set()
    for a in sib:
        for x in [a["album"], *a["siblings"][:MAX_SIB]]:
            if x["id"] not in seen and x.get("title") and x.get("artist"):
                seen.add(x["id"])
                out.append({"id": x["id"], "artist": x["artist"], "title": x["title"], "breaking": False})
    (DATA / "audio-subset-audit.json").write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    print(f"audio-subset-audit: {len(out)} albums ({len(sib)} audit albums + siblings)")


def load_vecs(name: str) -> dict:
    sub = json.loads((DATA / f"{name}.json").read_text(encoding="utf-8"))
    suffix = name.replace("audio-subset", "")
    f = DATA / f"audio-ast{suffix}.f32"
    if not f.exists():
        return {}
    V = np.fromfile(f, dtype=np.float32).reshape(len(sub), -1)
    M = np.fromfile(DATA / f"audio-ast{suffix}.mask", dtype=np.uint8).astype(bool)
    V = V / (np.linalg.norm(V, axis=1, keepdims=True) + 1e-9)
    return {q["id"]: V[i] for i, q in enumerate(sub) if M[i]}


def scores(v: np.ndarray, sibs: list[np.ndarray]) -> tuple[float, float]:
    S = np.stack(sibs)
    m = S.mean(0)
    raw = 1 - float(v @ m / (np.linalg.norm(m) + 1e-9))
    loo = []
    for j in range(len(S)):
        o = np.delete(S, j, 0).mean(0)
        loo.append(1 - float(S[j] @ o / (np.linalg.norm(o) + 1e-9)))
    return raw, raw / (np.mean(loo) + 1e-6)


def auc(y: np.ndarray, s: np.ndarray) -> float:
    pos, neg = s[y == 1], s[y == 0]
    if not len(pos) or not len(neg):
        return float("nan")
    allv = np.concatenate([pos, neg])
    ranks = np.argsort(np.argsort(allv, kind="mergesort"), kind="mergesort") + 1.0
    # average ranks for ties
    for val in np.unique(allv):
        idx = np.where(allv == val)[0]
        if len(idx) > 1:
            ranks[idx] = ranks[idx].mean()
    return float((ranks[: len(pos)].sum() - len(pos) * (len(pos) + 1) / 2) / (len(pos) * len(neg)))


def boot_auc(y, s, groups, n=2000, seed=1):
    rng = np.random.default_rng(seed)
    ug = np.unique(groups)
    idx_by = {g: np.where(groups == g)[0] for g in ug}
    out = []
    for _ in range(n):
        pick = np.concatenate([idx_by[g] for g in rng.choice(ug, len(ug))])
        a = auc(y[pick], s[pick])
        if a == a:
            out.append(a)
    out = np.sort(out)
    return [float(out[int(0.025 * len(out))]), float(out[int(0.975 * len(out))])], [float(out[int(0.05 * len(out))]), float(out[int(0.95 * len(out))])]


def main_set() -> dict:
    rows = jl(DATA / "encoder-sample.jsonl")
    vec = {**load_vecs("audio-subset"), **load_vecs("audio-subset-sib")}
    sub = json.loads((DATA / "audio-subset.json").read_text(encoding="utf-8"))
    sub_ids = {q["id"] for q in sub}
    by_art = collections.defaultdict(list)
    for r in rows:
        by_art[r["artist"]].append(r)
    Y, R, N, G = [], [], [], []
    for r in rows:
        if r["id"] not in sub_ids or r["id"] not in vec:
            continue
        sibs = [vec[x["id"]] for x in by_art[r["artist"]] if x["id"] != r["id"] and x["id"] in vec]
        if len(sibs) < 2:
            continue
        raw, norm = scores(vec[r["id"]], sibs)
        Y.append(int(bool(r["breakingGenre"])))
        R.append(raw)
        N.append(norm)
        G.append(r["artist"])
    Y, R, N, G = map(np.array, (Y, R, N, G))
    res = {"albumsWithAudio": int(sum(1 for i in sub_ids if i in vec)), "qualifying": int(len(Y)),
           "breaking": int(Y.sum()), "artists": int(len(np.unique(G))), "baseRate": float(Y.mean()) if len(Y) else None}
    for name, s in (("raw", R), ("norm", N)):
        a = auc(Y, s)
        ci95, ci90 = boot_auc(Y, s, G)
        thr = np.quantile(s, 0.9)
        flag = s >= thr
        res[name] = {"auc": a, "ci95": ci95, "ci90": ci90, "precisionTop10": float(Y[flag].mean()),
                     "recallTop10": float(Y[flag].sum() / max(1, Y.sum())), "thresholdTop10": float(thr),
                     "pass": bool(a >= 0.70 and ci95[0] > 0.60)}
    res["gatePass"] = bool(res["raw"]["pass"] or res["norm"]["pass"]) if len(Y) else False
    return res


def audit_set() -> dict:
    p = DATA / "audit-siblings.json"
    if not p.exists():
        return {"note": "no audit-siblings.json"}
    sib = json.loads(p.read_text(encoding="utf-8"))
    vec = load_vecs("audio-subset-audit")
    md = (CS269 / "results" / "audit-rym.md").read_text(encoding="utf-8")
    sec = md.split("## Per album", 1)[1]
    rym = {}
    for line in sec.splitlines():
        m = re.match(r"\|\s*(\d+)\s*\|[^|]*\|[^|]*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|", line)
        if m:
            rym[int(m.group(1))] = (m.group(2), m.group(4))  # rym family, artist family
    key = {k["id"]: k for k in json.loads((CS269 / "data" / "audit-key.json").read_text(encoding="utf-8"))}
    Y, R, N, G, n_rym = [], [], [], [], 0
    for a in sib:
        k = key.get(a["album"]["id"])
        if not k or k["n"] not in rym:
            continue
        n_rym += 1
        if a["album"]["id"] not in vec:
            continue
        sv = [vec[s["id"]] for s in a["siblings"][:MAX_SIB] if s["id"] in vec]
        if len(sv) < 2:
            continue
        raw, norm = scores(vec[a["album"]["id"]], sv)
        fam, art = rym[k["n"]]
        Y.append(int(fam != art))
        R.append(raw)
        N.append(norm)
        G.append(a["album"]["id"])
    Y, R, N, G = map(np.array, (Y, R, N, G))
    res = {"withRymFamily": n_rym, "qualifying": int(len(Y)), "trulyBreaks": int(Y.sum()) if len(Y) else 0}
    for name, s in (("raw", R), ("norm", N)):
        if len(Y) and 0 < Y.sum() < len(Y):
            ci95, ci90 = boot_auc(Y, s, G)
            res[name] = {"auc": auc(Y, s), "ci95": ci95, "ci90": ci90}
    return res


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--prepare", action="store_true")
    ap.add_argument("--prepare-audit", action="store_true")
    a = ap.parse_args()
    if a.prepare:
        return prepare()
    if a.prepare_audit:
        return prepare_audit()
    res = {"main": main_set(), "audit": audit_set()}
    print(json.dumps(res, indent=1))
    o = ROOT / "runs"
    o.mkdir(exist_ok=True)
    (o / f"a7-break-detect-{dt.date.today().isoformat()}.json").write_text(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
