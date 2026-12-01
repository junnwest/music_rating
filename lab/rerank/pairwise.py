"""Design C eval (docs/TASTE_MODEL_PLAN.md §3 C): can Claude, given a listener's own
ratings, tell the album they actually logged from one the live pools would offer?

Input (from `apps/web/scripts/eval-ranker.ts --dump`, gitignored):
  lab/data/ranker-pairs.jsonl     per held-out album: pos (logged) and neg (a random pool
                                  candidate NOT by an artist the user rated), with each
                                  baseline scorer's score
  lab/data/ranker-histories.json  each user's rated albums with scores

Pairwise accuracy (chance = 0.5) for: popularity, nearby (live), worlds (live),
learned-nosame (design A's head), and Claude. Slices: all, cross-artist.

  python -I lab/rerank/pairwise.py                       # dry run: baselines + cost estimate, no API calls
  python -I lab/rerank/pairwise.py --run [--max-pairs 150] [--users zero,junnwest,one]
  python -I lab/rerank/pairwise.py --export-batches DIR [--batch 10]   # blind batches for agents
  python -I lab/rerank/pairwise.py --score DIR [--tokens N]            # score DIR/answers-*.json

--export-batches is the no-API-key route: each batch file holds one user's history (minus
every album held out in that batch, so no answer leaks between questions) and ~10 A/B
questions, with no key. The key goes to DIR/key.json. Claude Code subagents answer each
batch into DIR/answers-<k>.json ({"q1": ["B", 0.7], ...}); --score then grades them.

--run needs the `anthropic` package and a credential the SDK can find (ANTHROPIC_API_KEY
or an `ant auth login` profile). It never uses a key from source.

PRIVACY: --run sends the chosen users' rating histories (titles, artists, scores; no
user ids or names) to the Anthropic API. The default --users is the three allowlisted
test accounts; pass --users all only once that's agreed for the other accounts.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import random
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
MODEL = "claude-opus-5-5"
PRICE_IN, PRICE_OUT, PRICE_CACHE_READ = 4.0, 20.0, 0.20  # $ / 1M tokens (Opus 5.5)

SYSTEM = """You help a music-logging app predict what a listener will log next.
You get the listener's own logged albums with their ratings (0.5-5), then two albums
they have not logged in the past history shown. One of them is an album the listener
actually went on to log; the other is a catalog album a recommender offered.
Judge from the listener's taste as shown by their ratings (genres, scenes, languages,
eras, artists), not from how famous or acclaimed an album is.
Answer with one line: the letter A or B, a space, and your probability (0.5-1.0)
that this letter is the album the listener logged. Example: "B 0.7"."""


def fmt(a: dict) -> str:
    g = ", ".join(a.get("genres") or []) or "no tags"
    y = a.get("year") or "?"
    return f"{a.get('title')} — {a.get('artist')} ({y}) [{g}]"


def history_text(hist: list[dict], exclude: str) -> str:
    rows = sorted((h for h in hist if h["id"] != exclude and h.get("score") is not None), key=lambda h: -h["score"])
    return "\n".join(f"{h['score']:.1f}  {fmt(h)}" for h in rows)


def acc(pairs: list[dict], key) -> float:
    s = 0.0
    for p in pairs:
        a, b = key(p["pos"]), key(p["neg"])
        s += 1.0 if a > b else 0.5 if a == b else 0.0
    return s / max(1, len(pairs))


def main() -> None:
    import sys as _sys
    _sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", action="store_true", help="call the API (costs money)")
    ap.add_argument("--users", default="zero,junnwest,one", help="comma list, or 'all'")
    ap.add_argument("--max-pairs", type=int, default=150)
    ap.add_argument("--seed", type=int, default=3)
    ap.add_argument("--effort", default="low")
    ap.add_argument("--export-batches", metavar="DIR")
    ap.add_argument("--batch", type=int, default=10)
    ap.add_argument("--score", metavar="DIR")
    ap.add_argument("--tokens", type=int, default=0, help="agent tokens spent, recorded in the run file")
    args = ap.parse_args()

    pairs = [json.loads(l) for l in (DATA / "ranker-pairs.jsonl").open(encoding="utf-8")]
    hists = json.loads((DATA / "ranker-histories.json").read_text(encoding="utf-8"))
    if args.users != "all":
        keep = set(args.users.split(","))
        pairs = [p for p in pairs if p["user"] in keep]
    rng = random.Random(args.seed)
    rng.shuffle(pairs)
    pairs = pairs[: args.max_pairs]
    for p in pairs:
        p["aIsPos"] = rng.random() < 0.5  # which letter the logged album gets

    slices = {"all": pairs, "cross-artist": [p for p in pairs if p["crossArtist"]]}
    print(f"pairs {len(pairs)} (cross-artist {len(slices['cross-artist'])}) from users {sorted({p['user'] for p in pairs})}")
    print("\npairwise accuracy (chance 0.5)")
    result: dict = {"model": MODEL, "effort": args.effort, "n": len(pairs), "slices": {}}
    for name, sel in slices.items():
        row = {k: acc(sel, lambda s, k=k: s["scores"][k]) for k in ("popularity", "nearby", "worlds", "learnedNosame")}
        result["slices"][name] = {"n": len(sel), **row}
        print(f"  {name:13} n={len(sel):3}  " + "  ".join(f"{k} {v:.3f}" for k, v in row.items()))

    # cost estimate: ~3.5 chars/token; history cached per user after the first call
    def prompt_for(p):
        a, b = (p["pos"], p["neg"]) if p["aIsPos"] else (p["neg"], p["pos"])
        hist = history_text(hists.get(p["user"], []), p["heldOut"])
        q = f"A: {fmt(a)}\nB: {fmt(b)}"
        return hist, q

    in_chars = sum(len(SYSTEM) + sum(len(x) for x in prompt_for(p)) for p in pairs)
    est_in = in_chars / 3.5 / 1e6
    est_out = len(pairs) * 400 / 1e6  # thinking + one line at low effort, rough
    print(f"\nestimated cost for --run: ~${est_in * PRICE_IN + est_out * PRICE_OUT:.2f} "
          f"(upper bound, no cache; {in_chars / 3.5 / 1000:.0f}k input tokens)")
    if pairs:
        print("\nsample question (history omitted):\n" + prompt_for(pairs[0])[1])

    if args.export_batches:
        out = Path(args.export_batches)
        out.mkdir(parents=True, exist_ok=True)
        key, k = {}, 0
        for u in sorted({p["user"] for p in pairs}):
            up = [p for p in pairs if p["user"] == u]
            for j in range(0, len(up), args.batch):
                chunk = up[j: j + args.batch]
                held = {p["heldOut"] for p in chunk}
                hist = [h for h in hists.get(u, []) if h["id"] not in held]
                lines = [SYSTEM.replace('Answer with one line', 'For each question, answer with'), "",
                         "The listener's logged albums (rating, title — artist):", history_text(hist, ""), ""]
                for p in chunk:
                    qid = f"b{k}q{len(key) + 1}"
                    a, b = (p["pos"], p["neg"]) if p["aIsPos"] else (p["neg"], p["pos"])
                    lines += [f"[{qid}]", f"A: {fmt(a)}", f"B: {fmt(b)}", ""]
                    key[qid] = {"aIsPos": p["aIsPos"], "crossArtist": p["crossArtist"], "user": u}
                (out / f"batch-{k}.txt").write_text("\n".join(lines), encoding="utf-8")
                k += 1
        (out / "key.json").write_text(json.dumps(key), encoding="utf-8")
        print(f"\nwrote {k} batches ({len(key)} questions) to {out}; key in key.json")
        return
    if args.score:
        d = Path(args.score)
        key = json.loads((d / "key.json").read_text(encoding="utf-8"))
        ans = {}
        for f in sorted(d.glob("answers-*.json")):
            ans.update(json.loads(f.read_text(encoding="utf-8")))
        got = []
        for qid, kq in key.items():
            letter, prob = (ans.get(qid) or [None, 0.5])[:2]
            prob = min(1.0, max(0.5, float(prob or 0.5)))
            if letter not in ("A", "B"):
                got.append((kq, 0.5))
                continue
            got.append((kq, prob if (letter == "A") == kq["aIsPos"] else 1 - prob))
        print(f"\nClaude Code subagents: {sum(q in ans for q in key)}/{len(key)} answered")
        for name in slices:
            sel = [q for kq, q in got if name == "all" or kq["crossArtist"]]
            a = sum(1.0 if q > 0.5 else 0.5 if q == 0.5 else 0.0 for q in sel) / max(1, len(sel))
            brier = sum((1 - q) ** 2 for q in sel) / max(1, len(sel))
            m = len(sel)
            # 90% bootstrap CI of accuracy
            rb = random.Random(7)
            hits = [1.0 if q > 0.5 else 0.5 if q == 0.5 else 0.0 for q in sel]
            bs = sorted(sum(rb.choice(hits) for _ in range(m)) / m for _ in range(2000)) if m else [0.0]
            result["slices"][name].update(claude=a, claudeBrier=brier, claudeCI90=[bs[100], bs[1900]] if m else None)
            print(f"  {name:13} n={m:3}  claude {a:.3f} [{bs[100]:.3f}, {bs[1900]:.3f}]  (Brier {brier:.3f}; 0.25 = coin flip)")
        result.update(route="claude-code-subagents", batch=args.batch, agentTokens=args.tokens)
        o = ROOT / "runs"
        o.mkdir(exist_ok=True)
        f = o / f"rerank-pairwise-agents-{dt.date.today().isoformat()}.json"
        f.write_text(json.dumps(result, indent=1))
        print(f"wrote {f}")
        return

    if not args.run:
        print("\ndry run: no API calls. Add --run with a credential to evaluate Claude.")
        return

    import anthropic

    client = anthropic.Anthropic()
    usage = {"in": 0, "out": 0, "cache_read": 0}
    claude: list[tuple[dict, float]] = []  # (pair, prob that pos was chosen)
    for i, p in enumerate(pairs):
        hist, q = prompt_for(p)
        try:
            r = client.beta.messages.create(
                model=MODEL,
                max_tokens=4000,
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
                output_config={"effort": args.effort},
                system=[
                    {"type": "text", "text": SYSTEM},
                    {"type": "text", "text": "The listener's logged albums (rating, title — artist):\n" + hist,
                     "cache_control": {"type": "ephemeral"}},
                ],
                messages=[{"role": "user", "content": q}],
            )
        except anthropic.RateLimitError:
            print("  rate limited; stopping early")
            break
        except anthropic.APIStatusError as e:
            print(f"  API error {e.status_code}; skipping pair {i}")
            continue
        except anthropic.APIConnectionError:
            print(f"  connection error; skipping pair {i}")
            continue
        u = r.usage
        usage["in"] += u.input_tokens + (u.cache_creation_input_tokens or 0)
        usage["cache_read"] += u.cache_read_input_tokens or 0
        usage["out"] += u.output_tokens
        if r.stop_reason == "refusal":
            claude.append((p, 0.5))
            continue
        text = "".join(b.text for b in r.content if b.type == "text").strip()
        m = re.search(r"\b([AB])\b\s*([01](?:\.\d+)?)?", text)
        if not m:
            claude.append((p, 0.5))
            continue
        letter, prob = m.group(1), float(m.group(2) or 0.75)
        prob = min(1.0, max(0.5, prob))
        chose_pos = (letter == "A") == p["aIsPos"]
        claude.append((p, prob if chose_pos else 1 - prob))
        if (i + 1) % 25 == 0:
            print(f"  {i + 1}/{len(pairs)}", flush=True)

    cost = usage["in"] / 1e6 * PRICE_IN + usage["cache_read"] / 1e6 * PRICE_CACHE_READ + usage["out"] / 1e6 * PRICE_OUT
    print(f"\nClaude ({MODEL}, effort {args.effort}), {len(claude)} answered, cost ${cost:.2f}")
    for name in slices:
        sel = [(p, q) for p, q in claude if name == "all" or p["crossArtist"]]
        a = sum(1.0 if q > 0.5 else 0.5 if q == 0.5 else 0.0 for _, q in sel) / max(1, len(sel))
        brier = sum((1 - q) ** 2 for _, q in sel) / max(1, len(sel))
        result["slices"][name]["claude"] = a
        result["slices"][name]["claudeBrier"] = brier
        print(f"  {name:13} n={len(sel):3}  claude {a:.3f}  (Brier {brier:.3f}; 0.25 = coin flip)")
    result["usage"], result["cost"] = usage, cost
    out = ROOT / "runs"
    out.mkdir(exist_ok=True)
    f = out / f"rerank-pairwise-{dt.date.today().isoformat()}.json"
    f.write_text(json.dumps(result, indent=1))
    print(f"wrote {f}")


if __name__ == "__main__":
    main()
