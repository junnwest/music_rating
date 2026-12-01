"""Branch A6 (docs/TASTE_MODEL_PLAN.md §8): does audio distance agree with a user's
stored taste-map layout?

Input: lab/data/map-<user>.json (apps/web/scripts/export-taste-map-albums.ts).
Fetches Deezer previews for the user's rated albums (same matching as
fetch_clips.py), embeds them with CLAP, deletes the clips, keeps vectors in
lab/data/map-<user>-clap.npz.

Per artist (map nodes are artists or artist-eras; an artist's position is the mean of
its nodes): audio vector = mean CLAP vector of its albums; tags vector = mean of its
albums' taxonomy-closure multi-hot. Over artists with audio:
  rho_audio = Spearman(audio cosine distance, map distance), 1,000-permutation p
  rho_tags  = Spearman(tags cosine distance, map distance)   (comparator)
  rho_audio|tags = partial Spearman, controlling for the tags distance

  python -I lab/audio/map_agreement.py [--user zero]
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import embed_audio as E  # noqa: E402
import fetch_clips as F  # noqa: E402

DATA = HERE.parents[0] / "data"


def ranks(x: np.ndarray) -> np.ndarray:
    r = np.empty(len(x))
    r[np.argsort(x, kind="stable")] = np.arange(len(x))
    return r


def spearman(a: np.ndarray, b: np.ndarray) -> float:
    return float(np.corrcoef(ranks(a), ranks(b))[0, 1])


def condensed(D: np.ndarray) -> np.ndarray:
    return D[np.triu_indices(len(D), 1)]


def cosdist(V: np.ndarray) -> np.ndarray:
    U = V / (np.linalg.norm(V, axis=1, keepdims=True) + 1e-9)
    return 1 - U @ U.T


def main() -> None:
    import sys as _sys
    _sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--user", default="zero")
    args = ap.parse_args()
    m = json.loads((DATA / f"map-{args.user}.json").read_text(encoding="utf-8"))
    cache = DATA / f"map-{args.user}-clap.npz"
    F.IDX.mkdir(parents=True, exist_ok=True)
    F.CLIPS.mkdir(parents=True, exist_ok=True)
    if cache.exists():
        z = np.load(cache, allow_pickle=True)
        vec = dict(zip(z["ids"].tolist(), z["vecs"]))
    else:
        for a in m["albums"]:
            F.one({"id": a["id"], "artist": a["artist"], "title": a["title"]})
        import torch

        torch.set_grad_enabled(False)
        f = E.make_embedder("clap", E.pick_device())
        vec = {}
        for a in m["albums"]:
            es = [f(w) for c in sorted(F.CLIPS.glob(f"{a['id']}_*.mp3")) if (w := E.decode(c, 48000)) is not None]
            if es:
                vec[a["id"]] = np.mean(es, axis=0)
            for c in F.CLIPS.glob(f"{a['id']}_*.mp3"):
                c.unlink()  # previews are temporary
        np.savez(cache, ids=np.array(list(vec)), vecs=np.array(list(vec.values())))
    print(f"{args.user}: layout v{m['version']}, {len(m['albums'])} rated albums, {len(vec)} with audio")

    pos: dict[str, list] = {}
    for k, p in m["positions"].items():
        aid = k.split(":")[1]
        pos.setdefault(aid, []).append(p)
    labels = sorted({l for a in m["albums"] for l in a["labels"]})
    li = {l: i for i, l in enumerate(labels)}
    arts = {}
    for a in m["albums"]:
        if a["artistId"] not in pos:
            continue
        d = arts.setdefault(a["artistId"], {"audio": [], "tags": [], "name": a["artist"]})
        t = np.zeros(len(labels))
        t[[li[l] for l in a["labels"]]] = 1
        d["tags"].append(t)
        if a["id"] in vec:
            d["audio"].append(vec[a["id"]])
    ids = [k for k, d in arts.items() if d["audio"] and np.sum(d["tags"]) > 0]
    n = len(ids)
    P = np.array([np.mean(pos[k], axis=0) for k in ids])
    A = np.array([np.mean(arts[k]["audio"], axis=0) for k in ids])
    T = np.array([np.mean(arts[k]["tags"], axis=0) for k in ids])
    Dm = condensed(np.linalg.norm(P[:, None] - P[None], axis=-1))
    Da, Dt = condensed(cosdist(A)), condensed(cosdist(T))
    ra, rt = spearman(Da, Dm), spearman(Dt, Dm)
    rat = spearman(Da, Dt)
    partial = (ra - rt * rat) / np.sqrt((1 - rt**2) * (1 - rat**2))
    rng = np.random.default_rng(0)
    Dfull = np.linalg.norm(P[:, None] - P[None], axis=-1)
    null_a, null_t = [], []
    for _ in range(1000):
        perm = rng.permutation(n)
        Dp = condensed(Dfull[perm][:, perm])
        null_a.append(spearman(Da, Dp))
        null_t.append(spearman(Dt, Dp))
    pa = (1 + sum(x >= ra for x in null_a)) / 1001
    pt = (1 + sum(x >= rt for x in null_t)) / 1001
    res = {"user": args.user, "layoutVersion": m["version"], "artists": n, "pairs": len(Dm),
           "rho_audio": ra, "p_audio": pa, "rho_tags": rt, "p_tags": pt, "rho_audio_tags": rat,
           "partial_audio_given_tags": float(partial)}
    print(json.dumps(res, indent=1))
    out = HERE.parents[0] / "runs"
    out.mkdir(exist_ok=True)
    (out / f"map-agreement-{args.user}.json").write_text(json.dumps(res, indent=1))


if __name__ == "__main__":
    main()
