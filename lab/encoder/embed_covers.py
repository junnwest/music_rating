"""Download the sample's covers and embed them with a frozen CLIP image encoder.

Design B prototype, docs/TASTE_MODEL_PLAN.md. Input from
apps/web/scripts/export-encoder-sample.ts:
  lab/data/encoder-sample.jsonl
Output (gitignored):
  lab/data/covers/<id>.jpg | <id>.bin   cached covers (.jpg = resized here, .bin = raw
                                        bytes from a machine without Pillow, e.g. Hoffman2)
  lab/data/encoder-cover.f32            N x 512 float32, L2-normalized, jsonl row order
  lab/data/encoder-cover.mask           N bytes, 1 = cover embedded

  python -I lab/encoder/embed_covers.py                       # download + embed
  python -I lab/encoder/embed_covers.py --download-only --workers 64 [--data DIR]
  python -I lab/encoder/embed_covers.py --embed-only

The download step needs only `requests` (Pillow optional), so it runs on the
cluster's stock Python; torch/transformers load only for the embed step.
No credentials needed: cover URLs are public (Cover Art Archive, Deezer, Last.fm, iTunes).
"""
from __future__ import annotations

import argparse
import io
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

try:
    from PIL import Image
except ImportError:  # the cluster's stock Python: save raw bytes, resize at embed time
    Image = None

DATA = Path(__file__).resolve().parents[1] / "data"
UA = {"User-Agent": "sillajuku-lab/0.1 (offline research)"}


def pick_device() -> str:
    import torch

    if torch.cuda.is_available():
        try:
            x = torch.ones(8, 8, device="cuda")
            (x @ x).sum().item()
            return "cuda"
        except Exception as e:  # noqa: BLE001
            print(f"  CUDA present but unusable ({type(e).__name__}); using CPU")
    return "cpu"


def thumb_url(url: str) -> str:
    # CLIP sees 224px; ask the CDNs for small images where the URL allows it.
    if "coverartarchive.org" in url:
        return url.replace("/front-500", "/front-250").replace("/front-1200", "/front-250")
    if "mzstatic.com" in url:
        return re.sub(r"/\d+x\d+(bb)?\.(jpg|png|webp)$", r"/300x300bb.jpg", url)
    return url


def cached(covers: Path, rid: str) -> Path | None:
    for ext in (".jpg", ".bin"):
        p = covers / f"{rid}{ext}"
        if p.exists() and p.stat().st_size > 0:
            return p
    return None


def fetch(covers: Path, item: tuple[str, str]) -> tuple[str, bool]:
    rid, url = item
    if cached(covers, rid):
        return rid, True
    for attempt in range(3):
        try:
            r = requests.get(thumb_url(url), headers=UA, timeout=25)
            if r.status_code == 200 and r.content:
                if Image is not None:
                    img = Image.open(io.BytesIO(r.content)).convert("RGB")
                    img.thumbnail((256, 256))
                    img.save(covers / f"{rid}.jpg", "JPEG", quality=88)
                else:
                    (covers / f"{rid}.bin").write_bytes(r.content)
                return rid, True
            if r.status_code in (403, 404, 410):
                return rid, False
        except Exception:  # noqa: BLE001
            pass
        time.sleep(1.5 * (attempt + 1))
    return rid, False


def download(rows: list[dict], covers: Path, workers: int) -> None:
    covers.mkdir(parents=True, exist_ok=True)
    items = [(r["id"], r["cover"]) for r in rows if r.get("cover")]
    todo = [it for it in items if not cached(covers, it[0])]
    print(f"covers: {len(items) - len(todo)} cached, {len(todo)} to fetch with {workers} workers", flush=True)
    good, t0 = 0, time.time()
    with ThreadPoolExecutor(workers) as ex:
        for i, (_, ok) in enumerate(ex.map(lambda it: fetch(covers, it), todo), 1):
            good += ok
            if i % 500 == 0:
                print(f"  {i}/{len(todo)}  ok {good}  {time.time() - t0:.0f}s  ({i / (time.time() - t0):.1f}/s)", flush=True)
    print(f"fetched {good}/{len(todo)} in {time.time() - t0:.0f}s", flush=True)


def embed(rows: list[dict], covers: Path, model_name: str, batch: int) -> None:
    import numpy as np
    import torch
    from transformers import CLIPModel, CLIPProcessor

    dev = pick_device()
    model = CLIPModel.from_pretrained(model_name).to(dev).eval()
    proc = CLIPProcessor.from_pretrained(model_name)
    dim = model.config.projection_dim
    emb = np.zeros((len(rows), dim), dtype=np.float32)
    mask = np.zeros(len(rows), dtype=np.uint8)
    todo = [(i, p) for i, r in enumerate(rows) if (p := cached(covers, r["id"]))]
    t0 = time.time()
    for s in range(0, len(todo), batch):
        imgs, keep = [], []
        for i, p in todo[s : s + batch]:
            try:
                imgs.append(Image.open(p).convert("RGB"))
                keep.append(i)
            except Exception:  # noqa: BLE001  (unreadable / not an image)
                pass
        if not imgs:
            continue
        with torch.no_grad():
            px = proc(images=imgs, return_tensors="pt")["pixel_values"].to(dev)
            f = torch.nn.functional.normalize(model.get_image_features(pixel_values=px), dim=-1)
        emb[keep] = f.float().cpu().numpy()
        mask[keep] = 1
        if (s // batch) % 10 == 0:
            print(f"  embedded {s + len(keep)}/{len(todo)}  {time.time() - t0:.0f}s", flush=True)
    emb.tofile(DATA / "encoder-cover.f32")
    mask.tofile(DATA / "encoder-cover.mask")
    print(f"wrote {int(mask.sum())}/{len(rows)} cover embeddings ({dim}-d, {model_name}) on {dev}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="openai/clip-vit-base-patch32")
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--batch", type=int, default=128)
    ap.add_argument("--data", type=Path, default=DATA, help="folder holding encoder-sample.jsonl and covers/")
    ap.add_argument("--download-only", action="store_true")
    ap.add_argument("--embed-only", action="store_true")
    args = ap.parse_args()

    rows = [json.loads(l) for l in (args.data / "encoder-sample.jsonl").open(encoding="utf-8")]
    covers = args.data / "covers"
    if not args.embed_only:
        download(rows, covers, args.workers)
    if not args.download_only:
        if Image is None:
            raise SystemExit("embedding needs Pillow")
        embed(rows, covers, args.model, args.batch)


if __name__ == "__main__":
    main()
