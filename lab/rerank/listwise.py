"""Design C2 (docs/TASTE_MODEL_PLAN.md §11, pre-registered there): can Claude, given a
listener's own ratings, put the album they went on to log into a top 20 picked from the
same candidate set `nearby` ranks?

Input (gitignored, from `apps/web/scripts/eval-ranker.ts --dump`):
  lab/data/ranker-topk.jsonl      per held-out album: nearby's top 100 + the logged album
  lab/data/ranker-histories.json  each user's rated albums

Cross-artist groups only, for the 3 allowlisted users. Each group's list also gets one
PLACEBO: an album another allowlisted user logged (not by an artist this user rated).
If Claude puts the placebo in its top 20 as often as the real one, it is spotting
"albums that don't look like the pool", not taste.

No API key needed: --export writes blind batch files (one user per batch; the batch's
history drops every album held out in it). One fresh Claude Code subagent per batch
writes DIR/answers-<k>.json = {"g<i>": [20 candidate numbers, best first]}.

  python -I lab/rerank/listwise.py --export DIR [--per-batch 8]
  python -I lab/rerank/listwise.py --score DIR [--tokens N]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
USERS = ("zero", "junnwest", "one")
K = 20

INSTR = """You help a music-logging app recommend what a listener will log next.
Below are the listener's own logged albums with their ratings (0.5-5, higher = liked more),
then, for each question, a numbered list of candidate albums they have not logged yet.
Exactly one candidate in each list is an album the listener actually went on to log.
For each question, pick the 20 candidates the listener is most likely to log, best first,
judging from the taste their ratings show (genres, scenes, languages, eras, artists), not
from how famous or acclaimed an album is. Questions are independent of each other."""


def hist_line(h: dict) -> str:
    g = ", ".join(h.get("genres") or []) or "no tags"
    return f"{h['score']:.1f}  {h['title']} — {h['artist']} ({h.get('year') or '?'}) [{g}]"


def norm_artist(a: str) -> str:
    return (a or "").strip().lower()


def export(out: Path, per_batch: int, seed: int) -> None:
    groups = [json.loads(l) for l in (DATA / "ranker-topk.jsonl").open(encoding="utf-8")]
    hists = json.loads((DATA / "ranker-histories.json").read_text(encoding="utf-8"))
    groups = [g for g in groups if g["user"] in USERS and g["crossArtist"]]
    rng = random.Random(seed)
    out.mkdir(parents=True, exist_ok=True)
    key, k, gi = {}, 0, 0
    for u in USERS:
        ug = [g for g in groups if g["user"] == u]
        own = hists.get(u, [])
        own_ids = {h["id"] for h in own}
        own_artists = {norm_artist(h["artist"]) for h in own}
        others = [h for v in USERS if v != u for h in hists.get(v, [])
                  if h["id"] not in own_ids and norm_artist(h["artist"]) not in own_artists]
        for j in range(0, len(ug), per_batch):
            chunk = ug[j: j + per_batch]
            held = {g["heldOut"] for g in chunk}
            hist = sorted((h for h in own if h["id"] not in held and h.get("score") is not None), key=lambda h: -h["score"])
            lines = [INSTR, "", "The listener's logged albums (rating, title — artist (year) [tags]):"]
            lines += [hist_line(h) for h in hist] + [""]
            for g in chunk:
                gi += 1
                cand_ids = {c["id"] for c in g["cands"]}
                pool = [h for h in others if h["id"] not in cand_ids]
                plc = rng.choice(pool)
                items = [{"id": c["id"], "title": c["title"], "artist": c["artist"], "nearby": c["nearby"],
                          "kind": "pos" if c["pos"] else "cand"} for c in g["cands"]]
                items.append({"id": plc["id"], "title": plc["title"], "artist": plc["artist"], "nearby": -1e9, "kind": "placebo"})
                rng.shuffle(items)
                lines.append(f"[g{gi}] candidates:")
                lines += [f"{n}. {it['title']} — {it['artist']}" for n, it in enumerate(items, 1)]
                lines.append("")
                key[f"g{gi}"] = {"user": u, "items": [{"kind": it["kind"], "nearby": it["nearby"]} for it in items]}
            lines.append('Answer as one JSON object: {"g<id>": [20 candidate numbers, best first], ...} for every question.')
            (out / f"batch-{k}.txt").write_text("\n".join(lines), encoding="utf-8")
            k += 1
    (out / "key.json").write_text(json.dumps(key), encoding="utf-8")
    print(f"wrote {k} batches ({len(key)} cross-artist groups) to {out}")


def score(d: Path, tokens: int) -> None:
    key = json.loads((d / "key.json").read_text(encoding="utf-8"))
    ans: dict = {}
    for f in sorted(d.glob("answers-*.json")):
        ans.update(json.loads(f.read_text(encoding="utf-8")))
    rows = []
    for gid, kq in key.items():
        items = kq["items"]
        pos = next(i for i, it in enumerate(items) if it["kind"] == "pos")
        plc = next(i for i, it in enumerate(items) if it["kind"] == "placebo")
        # nearby: rank among the real candidates + pos (placebo excluded), ties = mid-rank
        real = [i for i, it in enumerate(items) if it["kind"] != "placebo"]
        s = items[pos]["nearby"]
        nr = 1 + sum(items[i]["nearby"] > s for i in real) + (sum(items[i]["nearby"] == s for i in real) - 1) / 2
        picks, seen = [], set()
        for n in ans.get(gid) or []:
            try:
                n = int(n) - 1
            except (TypeError, ValueError):
                continue
            if 0 <= n < len(items) and n not in seen:
                seen.add(n)
                picks.append(n)
        picks = picks[:K]
        cr = picks.index(pos) + 1 if pos in picks else None
        rows.append({"answered": gid in ans, "nearby_hit": nr <= K, "nearby_ndcg": 1 / math.log2(nr + 1) if nr <= K else 0.0,
                     "claude_hit": cr is not None, "claude_ndcg": 1 / math.log2(cr + 1) if cr else 0.0,
                     "placebo_hit": plc in picks})
    n = len(rows)
    mean = lambda k: sum(r[k] for r in rows) / n

    def ci(f):
        rb = random.Random(11)
        bs = sorted(sum(f(rows[rb.randrange(n)]) for _ in range(n)) / n for _ in range(4000))
        return [bs[200], bs[3800]]

    res = {
        "route": "claude-code-subagents", "groups": n, "answered": sum(r["answered"] for r in rows), "agentTokens": tokens,
        "R20_nearby": mean("nearby_hit"), "R20_claude": mean("claude_hit"),
        "NDCG20_nearby": mean("nearby_ndcg"), "NDCG20_claude": mean("claude_ndcg"),
        "dNDCG_ci90": ci(lambda r: r["claude_ndcg"] - r["nearby_ndcg"]),
        "R20_placebo": mean("placebo_hit"),
        "dPosPlacebo_ci90": ci(lambda r: float(r["claude_hit"]) - float(r["placebo_hit"])),
    }
    res["primary_pass"] = res["R20_claude"] > res["R20_nearby"] and res["dNDCG_ci90"][0] > 0
    res["control_pass"] = res["dPosPlacebo_ci90"][0] > 0
    print(json.dumps(res, indent=1))
    o = ROOT / "runs"
    o.mkdir(exist_ok=True)
    (o / f"rerank-listwise-agents-{dt.date.today().isoformat()}.json").write_text(json.dumps(res, indent=1))


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--export", metavar="DIR")
    ap.add_argument("--score", metavar="DIR")
    ap.add_argument("--per-batch", type=int, default=8)
    ap.add_argument("--seed", type=int, default=4)
    ap.add_argument("--tokens", type=int, default=0)
    a = ap.parse_args()
    if a.export:
        export(Path(a.export), a.per_batch, a.seed)
    elif a.score:
        score(Path(a.score), a.tokens)
    else:
        ap.print_help()


if __name__ == "__main__":
    main()
