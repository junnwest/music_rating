"""Embed the fetched preview clips (lab/audio/fetch_clips.py) with one embedder.

docs/TASTE_MODEL_PLAN.md §8 branches:
  clap   A1  laion/clap-htsat-unfused audio embedding (512-d), 48 kHz
  ast    A2  MIT/ast-finetuned-audioset-10-10-0.4593 pooled output (768-d), 16 kHz, middle 10 s
             (stands in for MERT-v1-95M, which needs trust_remote_code)
  desc   A5  hand-made descriptors (torchaudio): RMS, spectral centroid/bandwidth/
             rolloff/flatness, ZCR, 20 MFCC mean+sd, onset-autocorrelation tempo (50-d)
  clapmusic A3  laion/larger_clap_music: run from the pinned venv (see lab/README.md)
  maest  A8  mtg-upf/discogs-maest-30s-pw-129e: sigmoid over 400 Discogs styles + 768-d pooled
             embedding (1168-d, probs first), 16 kHz, whole 30 s preview. The model's custom
             feature extractor is re-implemented here (no trust_remote_code).

Album vector = mean over its clips. Output (gitignored):
  lab/data/audio-<name>.f32 (N x d, audio-subset.json order) + audio-<name>.mask

  python -I lab/audio/embed_audio.py clap|ast|desc|clapmusic
  python -I lab/audio/embed_audio.py --cleanup        # delete every clip (after all embedders ran)
"""
from __future__ import annotations

import argparse
import json
import subprocess
import time
from pathlib import Path

import numpy as np
import torch

DATA = Path(__file__).resolve().parents[1] / "data"
CLIPS = DATA / "clips"
RATE = {"clap": 48000, "clapmusic": 48000, "ast": 16000, "desc": 22050, "maest": 16000}
MAEST_ID = "mtg-upf/discogs-maest-30s-pw-129e"


def pick_device() -> str:
    if torch.cuda.is_available():
        try:
            x = torch.ones(8, 8, device="cuda")
            (x @ x).sum().item()
            return "cuda"
        except Exception as e:  # noqa: BLE001
            print(f"  CUDA present but unusable ({type(e).__name__}); using CPU")
    return "cpu"


def decode(path: Path, sr: int) -> np.ndarray | None:
    try:
        raw = subprocess.run(["ffmpeg", "-v", "quiet", "-i", str(path), "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"],
                             capture_output=True, check=True).stdout
        w = np.frombuffer(raw, dtype=np.float32)
        return w if len(w) >= sr * 5 else None
    except Exception:  # noqa: BLE001
        return None


def make_embedder(name: str, dev: str):
    if name in ("clap", "clapmusic"):
        from transformers import ClapModel, ClapProcessor

        mid = "laion/clap-htsat-unfused" if name == "clap" else "laion/larger_clap_music"
        proc, model = ClapProcessor.from_pretrained(mid), ClapModel.from_pretrained(mid).to(dev).eval()

        def f(w):
            ai = proc(audio=[w], sampling_rate=48000, return_tensors="pt").to(dev)
            return torch.nn.functional.normalize(model.get_audio_features(**ai), dim=-1)[0].cpu().numpy()
        return f
    if name == "ast":
        from transformers import ASTFeatureExtractor, ASTModel

        mid = "MIT/ast-finetuned-audioset-10-10-0.4593"
        fe, model = ASTFeatureExtractor.from_pretrained(mid), ASTModel.from_pretrained(mid).to(dev).eval()

        def f(w):
            # AST takes ~10 s windows; embed the middle 10 s of the preview (CPU budget)
            seg = 16000 * 10
            s0 = max(0, (len(w) - seg) // 2)
            x = fe(w[s0 : s0 + seg], sampling_rate=16000, return_tensors="pt").to(dev)
            v = model(**x).pooler_output[0].cpu().numpy()
            return v / (np.linalg.norm(v) + 1e-9)
        return f
    if name == "maest":
        from transformers import ASTForAudioClassification
        from transformers.audio_utils import mel_filter_bank, spectrogram, window_function

        model = ASTForAudioClassification.from_pretrained(MAEST_ID).to(dev).eval()
        win = window_function(512, "hann")
        fb = mel_filter_bank(num_frequency_bins=257, num_mel_filters=96, min_frequency=0, max_frequency=8000,
                             sampling_rate=16000, norm="slaney", mel_scale="slaney")

        def f(w):
            # = feature_extraction_maest.py: logC mel, pad/truncate to 1876 frames, Discogs20 mean/std
            m = spectrogram(w.astype(np.float32), window=win, frame_length=512, hop_length=256, power=2,
                            mel_filters=fb, min_value=1e-30, mel_floor=1e-30, pad_mode="constant").T
            m = np.log10(1 + m * 10000)[:1876]
            if len(m) < 1876:
                m = np.pad(m, ((0, 1876 - len(m)), (0, 0)))
            x = torch.tensor((m - 2.06755686098554) / (1.268292820667291 * 2), dtype=torch.float32)[None].to(dev)
            emb = model.audio_spectrogram_transformer(input_values=x).pooler_output
            prob = torch.sigmoid(model.classifier(emb))[0]
            return np.concatenate([prob.cpu().numpy(), emb[0].cpu().numpy()])
        return f
    if name == "desc":
        import torchaudio

        sr = 22050
        mfcc = torchaudio.transforms.MFCC(sample_rate=sr, n_mfcc=20, melkwargs={"n_fft": 2048, "hop_length": 512, "n_mels": 64})
        win = torch.hann_window(2048)

        def f(w):
            x = torch.from_numpy(w.copy())
            S = torch.stft(x, 2048, 512, window=win, return_complex=True).abs()  # (freq, frames)
            freqs = torch.linspace(0, sr / 2, S.shape[0]).unsqueeze(1)
            p = S / (S.sum(0, keepdim=True) + 1e-9)
            cent = (freqs * p).sum(0)
            bw = torch.sqrt(((freqs - cent) ** 2 * p).sum(0))
            cum = torch.cumsum(p, 0)
            roll = freqs[(cum < 0.85).sum(0).clamp(max=S.shape[0] - 1), 0]
            flat = torch.exp(torch.log(S + 1e-9).mean(0)) / (S.mean(0) + 1e-9)
            frames = x[: len(x) // 512 * 512].view(-1, 512)
            rms = frames.pow(2).mean(1).sqrt()
            zcr = (frames[:, 1:].sign() != frames[:, :-1].sign()).float().mean(1)
            m = mfcc(x)
            # tempo: autocorrelation of the spectral-flux onset envelope, 60-200 BPM
            flux = torch.relu(S[:, 1:] - S[:, :-1]).sum(0)
            flux = flux - flux.mean()
            ac = torch.fft.irfft(torch.fft.rfft(flux, n=2 * len(flux)).abs() ** 2)[: len(flux)]
            fps = sr / 512
            lags = torch.arange(int(fps * 60 / 200), int(fps * 60 / 60) + 1)
            bpm = 60 * fps / lags[ac[lags].argmax()].item()
            feats = [rms.mean(), rms.std(), cent.mean() / 1000, cent.std() / 1000, bw.mean() / 1000, roll.mean() / 1000,
                     flat.mean(), zcr.mean(), zcr.std(), torch.tensor(bpm / 100)]
            v = torch.cat([torch.stack([torch.as_tensor(t, dtype=torch.float32) for t in feats]), m.mean(1) / 100, m.std(1) / 100])
            return v.numpy()
        return f
    raise SystemExit(f"unknown embedder {name}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("name", nargs="?")
    ap.add_argument("--cleanup", action="store_true")
    ap.add_argument("--subset", default="audio-subset", help="lab/data/<name>.json; outputs get the suffix after audio-subset")
    args = ap.parse_args()
    if args.cleanup:
        n = 0
        for p in CLIPS.glob("*.mp3"):
            p.unlink()
            n += 1
        print(f"deleted {n} clips")
        return
    subset = json.loads((DATA / f"{args.subset}.json").read_text(encoding="utf-8"))
    suffix = args.subset.replace("audio-subset", "")
    dev = pick_device()
    torch.set_grad_enabled(False)
    import os
    if os.environ.get("THREADS"):
        torch.set_num_threads(int(os.environ["THREADS"]))
    f = make_embedder(args.name, dev)
    sr = RATE[args.name]
    vecs, mask, t0 = None, np.zeros(len(subset), dtype=np.uint8), time.time()
    for i, q in enumerate(subset):
        clips = sorted(CLIPS.glob(f"{q['id']}_*.mp3"))
        es = []
        for c in clips:
            w = decode(c, sr)
            if w is not None:
                es.append(f(w))
        if es:
            v = np.mean(es, axis=0).astype(np.float32)
            if vecs is None:
                vecs = np.zeros((len(subset), len(v)), dtype=np.float32)
            vecs[i], mask[i] = v, 1
        if (i + 1) % 250 == 0:
            print(f"  {args.name} {i + 1}/{len(subset)} embedded {int(mask.sum())}  {time.time() - t0:.0f}s", flush=True)
    vecs.tofile(DATA / f"audio-{args.name}{suffix}.f32")
    mask.tofile(DATA / f"audio-{args.name}{suffix}.mask")
    print(f"wrote audio-{args.name}.f32: {int(mask.sum())}/{len(subset)} albums, {vecs.shape[1]}-d, on {dev}, {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
