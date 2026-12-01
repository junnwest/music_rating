"""Embed the sample's texts with a local multilingual encoder: the leak-free text test.

docs/TASTE_MODEL_PLAN.md §7. Input: lab/data/encoder-texts.jsonl (from
apps/web/scripts/export-encoder-texts.ts). For each row two texts:
  clean  "title by artist[ / native title by native artist]"   (what an untagged album has)
  leaky  clean + ". genres"                                     (what jina's stored text had)
Output: lab/data/encoder-text-clean.f32, encoder-text-leaky.f32 (N x 768, L2-normalized).

  python -I lab/encoder/embed_texts.py [--model intfloat/multilingual-e5-base] [--batch 128]

Mean pooling with the "passage: " prefix (the e5 convention). Standard XLM-R
weights, no trust_remote_code.
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import torch
from transformers import AutoModel, AutoTokenizer

DATA = Path(__file__).resolve().parents[1] / "data"


def pick_device() -> str:
    if torch.cuda.is_available():
        try:
            x = torch.ones(8, 8, device="cuda")
            (x @ x).sum().item()
            return "cuda"
        except Exception as e:  # noqa: BLE001
            print(f"  CUDA present but unusable ({type(e).__name__}); using CPU")
    return "cpu"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="intfloat/multilingual-e5-base")
    ap.add_argument("--batch", type=int, default=128)
    args = ap.parse_args()
    rows = [json.loads(l) for l in (DATA / "encoder-texts.jsonl").open(encoding="utf-8")]
    dev = pick_device()
    tok = AutoTokenizer.from_pretrained(args.model)
    model = AutoModel.from_pretrained(args.model).to(dev).eval()
    for kind in ("clean", "leaky"):
        texts = [f"passage: {r[kind]}" for r in rows]
        out = np.zeros((len(rows), model.config.hidden_size), dtype=np.float32)
        t0 = time.time()
        for s in range(0, len(texts), args.batch):
            enc = tok(texts[s : s + args.batch], padding=True, truncation=True, max_length=64, return_tensors="pt").to(dev)
            with torch.no_grad():
                h = model(**enc).last_hidden_state
            m = enc["attention_mask"].unsqueeze(-1).float()
            v = torch.nn.functional.normalize((h * m).sum(1) / m.sum(1), dim=-1)
            out[s : s + len(v)] = v.cpu().numpy()
            if (s // args.batch) % 40 == 0:
                print(f"  {kind} {s + len(v)}/{len(texts)}  {time.time() - t0:.0f}s", flush=True)
        out.tofile(DATA / f"encoder-text-{kind}.f32")
        print(f"wrote encoder-text-{kind}.f32 ({out.shape[1]}-d) in {time.time() - t0:.0f}s on {dev}", flush=True)


if __name__ == "__main__":
    main()
