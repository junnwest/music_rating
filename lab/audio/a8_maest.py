"""Branch A8 (docs/TASTE_MODEL_PLAN.md §15, pre-registered there): MAEST's Discogs styles,
predicted from audio with no training, against RateYourMusic on the CS269 audit albums.

  (fetch_clips.py --subset audio-subset-maestaudit --refetch; embed_audio.py maest --subset audio-subset-maestaudit)
  python -I lab/audio/a8_maest.py --tops     # writes lab/data/maest-audit-top.json
  (cd ../cs269-certified-labeling && npx tsx ../music_rating/lab/audio/a8_family.mts)
  python -I lab/audio/a8_maest.py            # scores, writes lab/runs/a8-maest-rym-<date>.json
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import re
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
CS269 = ROOT.parents[1] / "cs269-certified-labeling"
MAEST_ID = "mtg-upf/discogs-maest-30s-pw-129e"
TOP_FAMILY = 5


def labels() -> list[str]:
    from huggingface_hub import hf_hub_download

    c = json.loads(Path(hf_hub_download(MAEST_ID, "config.json")).read_text(encoding="utf-8"))
    return [c["id2label"][str(i)] for i in range(len(c["id2label"]))]


def style(label: str) -> str:
    return label.split("---", 1)[-1]


def nm(s: str) -> str:
    return re.sub(r"[\W_]+", "", s.lower())


def load_probs(subset: str = "audio-subset-maestaudit") -> dict:
    sub = json.loads((DATA / f"{subset}.json").read_text(encoding="utf-8"))
    suffix = subset.replace("audio-subset", "")
    V = np.fromfile(DATA / f"audio-maest{suffix}.f32", dtype=np.float32).reshape(len(sub), -1)
    M = np.fromfile(DATA / f"audio-maest{suffix}.mask", dtype=np.uint8).astype(bool)
    return {q["id"]: V[i, :400] for i, q in enumerate(sub) if M[i]}


def tops(variant: str = "") -> None:
    L = labels()
    P = load_probs()
    albums = {}
    for i, p in P.items():
        top = [L[j] for j in np.argsort(-p)[:TOP_FAMILY]]
        names = [style(l) for l in top]
        if variant == "parent":  # EXPLORATORY (not pre-registered): add each style's Discogs parent genre
            names += [g for g in dict.fromkeys(l.split("---", 1)[0] for l in top)]
        albums[i] = names
    (DATA / f"maest-audit-top{variant and '-' + variant}.json").write_text(json.dumps({"albums": albums, "styles": sorted({style(l) for l in L})}, ensure_ascii=False), encoding="utf-8")
    print(f"maest-audit-top: {len(albums)} albums with audio")


def wilson(k: int, n: int):
    if not n:
        return None
    z, p = 1.96, k / n
    d = 1 + z * z / n
    c, h = (p + z * z / (2 * n)) / d, z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(max(0.0, c - h), 3), round(min(1.0, c + h), 3)]


def rate(k: int, n: int) -> dict:
    return {"k": k, "n": n, "rate": k / n if n else None, "ci95": wilson(k, n)}


def boot(f, n: int, B: int = 4000, seed: int = 1):
    rng = np.random.default_rng(seed)
    xs = sorted(f(rng.integers(0, n, n)) for _ in range(B))
    xs = [x for x in xs if x == x]
    return [round(xs[int(0.025 * len(xs))], 3), round(xs[int(0.975 * len(xs)) - 1], 3)]


def score(variant: str = "") -> dict:
    L = labels()
    P = load_probs()
    fam = json.loads((DATA / f"maest-audit-family{variant and '-' + variant}.json").read_text(encoding="utf-8"))
    key = {k["n"]: k for k in json.loads((CS269 / "data" / "audit-key.json").read_text(encoding="utf-8"))}
    rym = {}
    for line in (CS269 / "data" / "rym-audit.jsonl").read_text(encoding="utf-8").splitlines():
        if line.strip():
            r = json.loads(line)
            rym[r["n"]] = r  # last record for an n wins, as in audit-rym.ts
    md = (CS269 / "results" / "audit-rym.md").read_text(encoding="utf-8").split("## Per album", 1)[1]
    rfam = {}
    for line in md.splitlines():
        m = re.match(r"\|\s*(\d+)\s*\|[^|]*\|[^|]*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|", line)
        if m:
            rfam[int(m.group(1))] = m.group(2)

    # (a) family accuracy, (c) break detection
    rows = []
    for n, f in sorted(rfam.items()):
        k = key[n]
        if k["id"] not in P:
            continue
        rows.append({"n": n, "rym": f, "maest": fam["albums"].get(k["id"]), "artist": k["artistFamily"], "catalog": k["truthFamily"]})
    N = len(rows)
    mc = np.array([r["maest"] == r["rym"] for r in rows], float)
    ac = np.array([r["artist"] == r["rym"] for r in rows], float)
    cc = np.array([r["catalog"] == r["rym"] for r in rows], float)
    a = {"n": N, "rymFamilyAlbums": len(rfam), "maestNoFamily": sum(r["maest"] is None for r in rows),
         "maest": rate(int(mc.sum()), N), "artistBaseline": rate(int(ac.sum()), N), "catalogBaseline": rate(int(cc.sum()), N),
         "maestMinusArtist": float(mc.mean() - ac.mean()) if N else None,
         "maestMinusArtist_ci95": boot(lambda i: float(mc[i].mean() - ac[i].mean()), N) if N else None,
         "maestMinusCatalog": float(mc.mean() - cc.mean()) if N else None,
         "maestMinusCatalog_ci95": boot(lambda i: float(mc[i].mean() - cc[i].mean()), N) if N else None}
    a["pass"] = bool(N and a["maestMinusArtist"] > 0)
    a["clear"] = bool(a["pass"] and a["maestMinusArtist_ci95"][0] > 0)

    cr = [r for r in rows if r["maest"] is not None]
    brk = np.array([r["rym"] != r["artist"] for r in cr])
    dep = np.array([r["maest"] != r["artist"] for r in cr], float)

    def gap(i):
        b, d = brk[i], dep[i]
        if not b.any() or b.all():
            return float("nan")
        return float(d[b].mean() - d[~b].mean())

    c = {"n": len(cr), "trulyBreaks": rate(int(dep[brk].sum()), int(brk.sum())), "agreesWithArtist": rate(int(dep[~brk].sum()), int((~brk).sum())),
         "gap": gap(np.arange(len(cr))) if len(cr) else None, "gap_ci95": boot(gap, len(cr)) if len(cr) else None,
         "clapCs269": {"trulyBreaks": 0.855, "agrees": 0.806}}
    c["pass"] = bool(c["gap"] is not None and c["gap"] == c["gap"] and c["gap"] >= 0.20)

    # (b) tag overlap
    names = {nm(style(l)) for l in L}
    hits5 = hits10 = nb = 0
    for n, r in sorted(rym.items()):
        k = key.get(n)
        if not r.get("pri") or not k or k["id"] not in P:
            continue
        order = [nm(style(L[j])) for j in np.argsort(-P[k["id"]])[:10]]
        want = {nm(g) for g in r["pri"]}
        nb += 1
        hits5 += bool(want & set(order[:5]))
        hits10 += bool(want & set(order))
    allpri = sorted({g for r in rym.values() for g in r.get("pri") or []})
    b = {"n": nb, "top5": rate(hits5, nb), "top10": rate(hits10, nb), "distinctRymPrimary": len(allpri),
         "withDiscogsName": sum(nm(g) in names for g in allpri), "withDiscogsNameList": [g for g in allpri if nm(g) in names],
         "stylesWithFamilyAlone": sum(v is not None for v in fam["styles"].values())}
    return {"model": MAEST_ID, "topForFamily": TOP_FAMILY, "a_family": a, "b_tags": b, "c_break": c, "rows": rows}


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--tops", action="store_true")
    ap.add_argument("--variant", default="", help="'parent' = EXPLORATORY: style names plus their Discogs parent genres")
    a = ap.parse_args()
    if a.tops:
        return tops(a.variant)
    res = score(a.variant)
    res["variant"] = a.variant or "pre-registered"
    print(json.dumps({k: v for k, v in res.items() if k != "rows"}, indent=1, ensure_ascii=False))
    o = ROOT / "runs"
    o.mkdir(exist_ok=True)
    (o / f"a8-maest-rym{a.variant and '-' + a.variant}-{dt.date.today().isoformat()}.json").write_text(json.dumps(res, indent=1, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
