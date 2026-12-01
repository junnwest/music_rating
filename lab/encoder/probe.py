"""Design B prototype: does cover art (or jina) add genre signal beyond the artist prior?

Multi-label linear probes predicting an album's taxonomy-closure labels, split
BY ARTIST (80/20), evaluated on all test albums and on the albums whose own
genres break from their artist's (breakingGenre). docs/TASTE_MODEL_PLAN.md §3 B.

  python -I lab/encoder/probe.py [--min-label 20] [--seed 0]

Feature sets:
  prior-raw    the artist prior itself as the score (no training): the baseline
  prior        logistic probe on the prior vector
  prior+cover  + CLIP image embedding                     (leak-free)
  prior+jina   + jina-v3 text embedding                   (LEAKS: jina's input text
               "title by artist. genres" contains the album's own tags, so this is
               an upper bound, not what an untagged album would get)
  cover / jina alone, and prior+cover+jina

Metrics: LRAP (label-ranking average precision per album) and macro AP over
labels with >= 5 positives in the slice; for the gated tag fill, precision and
coverage of NEW labels (not already >= 0.15 in the prior) at p >= tau.
Output: table on stdout + lab/runs/encoder-probe-<date>.json
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
from pathlib import Path

import numpy as np
import torch

def pick_device() -> str:
    if torch.cuda.is_available():
        try:
            x = torch.ones(8, 8, device="cuda")
            (x @ x).sum().item()
            return "cuda"
        except Exception as e:  # noqa: BLE001
            print(f"  CUDA present but unusable ({type(e).__name__}); using CPU")
    return "cpu"


ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
DEVICE = pick_device()


def lrap(y: np.ndarray, s: np.ndarray) -> float:
    out = []
    for yi, si in zip(y, s):
        pos = np.flatnonzero(yi)
        if not len(pos):
            continue
        order = np.argsort(-si, kind="stable")
        rank = np.empty_like(order)
        rank[order] = np.arange(1, len(si) + 1)
        pr = np.sort(rank[pos])
        out.append(np.mean(np.arange(1, len(pr) + 1) / pr))
    return float(np.mean(out)) if out else float("nan")


def macro_ap(y: np.ndarray, s: np.ndarray, min_pos: int = 5) -> float:
    aps = []
    for j in range(y.shape[1]):
        p = y[:, j].sum()
        if p < min_pos:
            continue
        order = np.argsort(-s[:, j], kind="stable")
        yj = y[order, j]
        hits = np.cumsum(yj)
        aps.append(float(np.sum((hits / np.arange(1, len(yj) + 1)) * yj) / p))
    return float(np.mean(aps)) if aps else float("nan")


def fit_probe(X: np.ndarray, Y: np.ndarray, l2: float, epochs: int = 300) -> tuple[torch.Tensor, torch.Tensor, np.ndarray, np.ndarray]:
    dev = DEVICE
    mu, sd = X.mean(0), X.std(0) + 1e-6
    Xt = torch.tensor((X - mu) / sd, dtype=torch.float32, device=dev)
    Yt = torch.tensor(Y, dtype=torch.float32, device=dev)
    W = torch.zeros(X.shape[1], Y.shape[1], device=dev, requires_grad=True)
    b = torch.zeros(Y.shape[1], device=dev, requires_grad=True)
    opt = torch.optim.LBFGS([W, b], lr=1, max_iter=epochs, line_search_fn="strong_wolfe")

    def closure():
        opt.zero_grad()
        loss = torch.nn.functional.binary_cross_entropy_with_logits(Xt @ W + b, Yt) + l2 * (W * W).sum() / X.shape[0]
        loss.backward()
        return loss

    opt.step(closure)
    return W.detach(), b.detach(), mu, sd


def predict(m, X: np.ndarray) -> np.ndarray:
    W, b, mu, sd = m
    Xt = torch.tensor((X - mu) / sd, dtype=torch.float32, device=W.device)
    return torch.sigmoid(Xt @ W + b).cpu().numpy()


def main() -> None:
    import sys as _sys
    _sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--min-label", type=int, default=20)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--l2", type=float, default=None, help="fixed L2; default picks from a grid on a validation split")
    ap.add_argument("--sets", default=None, help="comma list of feature sets to fit (default: all available)")
    ap.add_argument("--tag", default="", help="suffix for the output file name")
    ap.add_argument("--audio", default=None, help="comma list of lab/data/audio-<name>.f32 blocks (§8); restricts to albums that have all of them")
    args = ap.parse_args()

    rows = [json.loads(l) for l in (DATA / "encoder-sample.jsonl").open(encoding="utf-8")]
    n = len(rows)
    jina = np.fromfile(DATA / "encoder-jina.f32", dtype=np.float32).reshape(n, -1)
    cover = np.fromfile(DATA / "encoder-cover.f32", dtype=np.float32).reshape(n, -1)
    cmask = np.fromfile(DATA / "encoder-cover.mask", dtype=np.uint8).astype(bool)
    jmask = np.array([r["hasJina"] for r in rows])
    keep = cmask & jmask  # compare feature sets on the same albums
    print(f"albums {n}; with cover {cmask.sum()}, with jina {jmask.sum()}, both {keep.sum()}")
    rows = [r for r, k in zip(rows, keep) if k]
    jina, cover = jina[keep], cover[keep]
    # leak-free text test (embed_texts.py): e5 over "title by artist" with and without the tags
    text = {}
    for kind in ("clean", "leaky"):
        f = DATA / f"encoder-text-{kind}.f32"
        if f.exists():
            text[kind] = np.fromfile(f, dtype=np.float32).reshape(n, -1)[keep]
    audio: dict[str, np.ndarray] = {}
    if args.audio:
        sub_ids = [q["id"] for q in json.loads((DATA / "audio-subset.json").read_text(encoding="utf-8"))]
        where = {i: k for k, i in enumerate(sub_ids)}
        sel = np.array([r["id"] in where for r in rows])
        for nm in args.audio.split(","):
            V = np.fromfile(DATA / f"audio-{nm}.f32", dtype=np.float32).reshape(len(sub_ids), -1)
            M = np.fromfile(DATA / f"audio-{nm}.mask", dtype=np.uint8).astype(bool)
            A = np.zeros((len(rows), V.shape[1]), dtype=np.float32)
            for i, r in enumerate(rows):
                k = where.get(r["id"])
                if k is None or not M[k]:
                    sel[i] = False
                else:
                    A[i] = V[k]
            audio[nm] = A
        rows = [r for r, s_ in zip(rows, sel) if s_]
        jina, cover = jina[sel], cover[sel]
        text = {k: v[sel] for k, v in text.items()}
        audio = {k: v[sel] for k, v in audio.items()}
        print(f"audio mode ({args.audio}): {len(rows)} albums with every audio block, "
              f"{sum(r['breakingGenre'] for r in rows)} breaking")

    from collections import Counter

    lab_count = Counter(l for r in rows for l in r["labels"])
    labels = sorted(l for l, c in lab_count.items() if c >= args.min_label)
    li = {l: j for j, l in enumerate(labels)}
    pri_count = Counter(k for r in rows for k in r["prior"])
    pkeys = sorted(set(labels) | {k for k, c in pri_count.items() if c >= args.min_label})
    pi = {k: j for j, k in enumerate(pkeys)}
    Y = np.zeros((len(rows), len(labels)), dtype=np.float32)
    P = np.zeros((len(rows), len(pkeys)), dtype=np.float32)
    for i, r in enumerate(rows):
        for l in r["labels"]:
            if l in li:
                Y[i, li[l]] = 1
        for k, v in r["prior"].items():
            if k in pi:
                P[i, pi[k]] = v
    prior_raw = P[:, [pi[l] for l in labels]]
    brk = np.array([r["breakingGenre"] for r in rows])

    rng = np.random.default_rng(args.seed)
    artists = sorted({r["artist"] for r in rows})
    rng.shuffle(artists)
    test_a = set(artists[: len(artists) // 5])
    val_a = set(artists[len(artists) // 5 : 2 * len(artists) // 5])
    te = np.array([r["artist"] in test_a for r in rows])
    va = np.array([r["artist"] in val_a for r in rows])
    tr = ~te & ~va
    print(f"labels {len(labels)}, prior dims {len(pkeys)}; train {tr.sum()} / val {va.sum()} / test {te.sum()} albums "
          f"({len(test_a)} test artists); breaking in test {int((te & brk).sum())}")

    feats = {
        "prior": P,
        "cover": cover,
        "jina": jina,
        "prior+cover": np.hstack([P, cover]),
        "prior+jina": np.hstack([P, jina]),
        "prior+cover+jina": np.hstack([P, cover, jina]),
    }
    for kind, T in text.items():
        feats[f"e5-{kind}"] = T
        feats[f"prior+e5-{kind}"] = np.hstack([P, T])
    if "clean" in text:
        feats["prior+cover+e5-clean"] = np.hstack([P, cover, text["clean"]])
    if audio:
        feats = {"prior": P, "prior+cover+jina": np.hstack([P, cover, jina])}
        if "clean" in text:
            feats["prior+e5-clean"] = np.hstack([P, text["clean"]])
        for nm, A in audio.items():
            feats[f"audio-{nm}"] = A
            feats[f"prior+audio-{nm}"] = np.hstack([P, A])
        best = "clap" if "clap" in audio else next(iter(audio))
        feats[f"prior+cover+jina+audio-{best}"] = np.hstack([P, cover, jina, audio[best]])
    if args.sets:
        want = set(args.sets.split(","))
        feats = {k: v for k, v in feats.items() if k in want}
    scores: dict[str, np.ndarray] = {"prior-raw": prior_raw}
    chosen_l2: dict[str, float] = {}
    for name, X in feats.items():
        grid = [args.l2] if args.l2 is not None else [0.01, 0.1, 1.0, 10.0]
        best = None
        for l2 in grid:
            m = fit_probe(X[tr], Y[tr], l2)
            v = lrap(Y[va], predict(m, X[va]))
            if best is None or v > best[0]:
                best = (v, l2)
        chosen_l2[name] = best[1]
        m = fit_probe(X[tr | va], Y[tr | va], best[1])
        scores[name] = predict(m, X)
        print(f"  fit {name} (l2={best[1]})", flush=True)

    # "new" labels for the gate: not already a main prior genre (>= 0.15)
    newmask = prior_raw < 0.15
    slices = {"test · all": te, "test · breakingGenre": te & brk}
    result: dict = {"labels": len(labels), "l2": chosen_l2, "slices": {}}
    for sname, sm in slices.items():
        print(f"\n{sname} (n={int(sm.sum())})")
        print("  features            LRAP    macroAP   new-label precision / coverage at p>=0.5, 0.7, 0.9")
        result["slices"][sname] = {"n": int(sm.sum())}
        for name, S in scores.items():
            y, s = Y[sm], S[sm]
            gate = []
            for tau in (0.5, 0.7, 0.9):
                pick = (s >= tau) & newmask[sm]
                npick = int(pick.sum())
                prec = float(y[pick].mean()) if npick else float("nan")
                gate.append((tau, prec, npick / max(1, len(y))))
            rec = {"lrap": lrap(y, s), "macroAP": macro_ap(y, s), "gate": gate}
            result["slices"][sname][name] = rec
            g = "  ".join(f"{p:.2f}/{c:.2f}" for _, p, c in gate)
            print(f"  {name:22}  {rec['lrap']:.3f}   {rec['macroAP']:.3f}     {g}")

    # bootstrap the key comparison on the breaking slice: prior+cover - prior (LRAP)
    sm = te & brk
    idx = np.flatnonzero(sm)
    if len(idx) > 10:
        def per(S):
            return np.array([lrap(Y[i : i + 1], S[i : i + 1]) for i in idx])
        base = per(scores["prior"]) if "prior" in scores else per(scores["prior-raw"])
        bs = np.random.default_rng(1)
        pairs = [(f"{k} - prior", per(S) - base) for k, S in scores.items() if k.startswith("prior+")]
        if "prior" in scores:
            pairs.append(("prior - prior-raw", base - per(scores["prior-raw"])))
        for lbl, d in pairs:
            boots = np.sort([d[bs.integers(0, len(d), len(d))].mean() for _ in range(2000)])
            ci = (float(boots[100]), float(boots[1900]))
            result.setdefault("bootstrap_breaking_lrap", {})[lbl] = {"mean": float(d.mean()), "ci90": ci}
            print(f"\n  breaking slice, LRAP {lbl}: {d.mean():+.3f}  90% CI [{ci[0]:+.3f}, {ci[1]:+.3f}]", end="")
        print()

    out = ROOT / "runs"
    out.mkdir(exist_ok=True)
    f = out / f"encoder-probe-{dt.date.today().isoformat()}{args.tag}.json"
    f.write_text(json.dumps(result, indent=1))
    print(f"\nwrote {f}")


if __name__ == "__main__":
    main()
