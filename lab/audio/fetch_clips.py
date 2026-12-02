"""Fetch Deezer 30-s previews for the audio subset (docs/TASTE_MODEL_PLAN.md §8).

Matching follows ../cs269-certified-labeling/src/audio/fetch_embed.py: Deezer public
API album search, normalised title AND artist must match, up to 3 tracks with a
preview (first, middle, last). Unlike that script, fetching is separate from
embedding so several embedders (embed_audio.py) run on the same clips. Clips are
TEMPORARY: embed_audio.py --cleanup deletes them once every embedder has run.

  python -I lab/audio/fetch_clips.py [--n 3000] [--workers 6]

Output (gitignored): lab/data/audio-subset.json (the chosen albums),
lab/data/audio-index/<id>.json (match status), lab/data/clips/<id>_<k>.mp3
"""
from __future__ import annotations

import argparse
import json
import random
import re
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

DATA = Path(__file__).resolve().parents[1] / "data"
IDX, CLIPS = DATA / "audio-index", DATA / "clips"
UA = {"User-Agent": "sillajuku-lab/0.1 (offline research)"}


class Limiter:
    """Deezer allows 50 requests / 5 s per IP; stay well under it."""

    def __init__(self, per_sec: float):
        self.gap, self.next, self.lock = 1.0 / per_sec, 0.0, threading.Lock()

    def wait(self):
        with self.lock:
            now = time.monotonic()
            t = max(now, self.next)
            self.next = t + self.gap
        time.sleep(max(0.0, t - now))


LIM = Limiter(6.0)
S = requests.Session()
S.headers.update(UA)


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKC", s or "").lower()
    s = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", s)
    s = re.sub(r"[‐‑–—]", "-", s).replace("’", "'")
    return re.sub(r"[^\w]+", " ", s, flags=re.UNICODE).strip()


def api(url: str, params=None):
    for attempt in range(5):
        LIM.wait()
        try:
            j = S.get(url, params=params, timeout=20).json()
        except Exception:  # noqa: BLE001
            time.sleep(2 + 2 * attempt)
            continue
        if isinstance(j, dict) and "error" in j:
            if j["error"].get("code") == 4:  # quota
                time.sleep(5)
                continue
            return None
        return j
    return None


def find_album(artist: str, title: str):
    A, T = norm(artist), norm(title)
    if not A or not T:
        return None
    for q in (f'artist:"{artist}" album:"{title}"', f"{artist} {title}"):
        for it in (api("https://api.deezer.com/search/album", {"q": q, "limit": 15}) or {}).get("data", []):
            dt, da = norm(it.get("title", "")), norm(it.get("artist", {}).get("name", ""))
            if dt == T and (da == A or (len(A) >= 3 and (A in da or da in A))):
                return it
    return None


REFETCH = False  # --refetch: download clips again for albums already matched "ok" (clips were deleted)


def one(q: dict) -> str:
    out = IDX / f"{q['id']}.json"
    if out.exists():
        st = json.loads(out.read_text(encoding="utf-8"))["status"]
        if not (REFETCH and st == "ok" and not any(CLIPS.glob(f"{q['id']}_*.mp3"))):
            return st
    rec = {"id": q["id"], "status": "no match", "clips": 0}
    al = find_album(q["artist"], q["title"])
    if al:
        rec["deezer"] = {"id": al["id"], "title": al.get("title"), "artist": al.get("artist", {}).get("name")}
        tr = [t for t in (api(f"https://api.deezer.com/album/{al['id']}/tracks", {"limit": 200}) or {}).get("data", []) if t.get("preview")]
        picks = [tr[i] for i in sorted({0, len(tr) // 2, len(tr) - 1})][:3] if tr else []
        n = 0
        for k, t in enumerate(picks):
            try:
                r = S.get(t["preview"], timeout=30)
                if r.status_code == 200 and len(r.content) > 20000:
                    (CLIPS / f"{q['id']}_{k}.mp3").write_bytes(r.content)
                    n += 1
            except Exception:  # noqa: BLE001
                pass
        rec.update(status="ok" if n else "no preview", clips=n)
    out.write_text(json.dumps(rec), encoding="utf-8")
    return rec["status"]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=3000)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--seed", type=int, default=5)
    ap.add_argument("--subset", default="audio-subset", help="lab/data/<name>.json; built here only for the default name")
    ap.add_argument("--refetch", action="store_true", help="re-download clips of albums matched before (match rules unchanged)")
    args = ap.parse_args()
    global REFETCH
    REFETCH = args.refetch
    IDX.mkdir(parents=True, exist_ok=True)
    CLIPS.mkdir(parents=True, exist_ok=True)

    sub = DATA / f"{args.subset}.json"
    if sub.exists() or args.subset != "audio-subset":
        queries = json.loads(sub.read_text(encoding="utf-8"))
    else:
        rows = [json.loads(l) for l in (DATA / "encoder-sample.jsonl").open(encoding="utf-8")]
        texts = {t["id"]: t for t in map(json.loads, (DATA / "encoder-texts.jsonl").open(encoding="utf-8"))}
        cmask = (DATA / "encoder-cover.mask").read_bytes()
        pool = [r for i, r in enumerate(rows) if cmask[i] and r["hasJina"] and texts.get(r["id"], {}).get("title")]
        brk = [r for r in pool if r["breakingGenre"]]
        rest = [r for r in pool if not r["breakingGenre"]]
        random.Random(args.seed).shuffle(rest)
        chosen = brk + rest[: max(0, args.n - len(brk))]
        queries = [{"id": r["id"], "artist": texts[r["id"]]["artist"], "title": texts[r["id"]]["title"],
                    "breaking": r["breakingGenre"]} for r in chosen]
        sub.write_text(json.dumps(queries, ensure_ascii=False), encoding="utf-8")
    print(f"subset {len(queries)} albums ({sum(q['breaking'] for q in queries)} breaking)", flush=True)

    t0, counts = time.time(), {}
    with ThreadPoolExecutor(args.workers) as ex:
        for i, st in enumerate(ex.map(one, queries), 1):
            counts[st] = counts.get(st, 0) + 1
            if i % 200 == 0:
                print(f"  {i}/{len(queries)} {counts} {time.time() - t0:.0f}s", flush=True)
    print(f"done {counts} in {time.time() - t0:.0f}s", flush=True)


if __name__ == "__main__":
    main()
