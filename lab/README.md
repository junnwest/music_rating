# lab/ — offline ML experiments

Offline only, never deployed (TASTE_MAP_PLAN.md D9). Experiments write small results to `lab/runs/`. Large, regenerable data goes in `lab/data/`, which is gitignored. Plan and results: [`docs/TASTE_MODEL_PLAN.md`](../docs/TASTE_MODEL_PLAN.md).

## encoder/ — design B prototype (does cover art add genre signal beyond the artist prior?)

Run from the repo root:

```powershell
cd apps/web; npx tsx --env-file=.env.local scripts/export-encoder-sample.ts --albums=20000; cd ../..
```

```powershell
python -I lab/encoder/embed_covers.py
```

```powershell
python -I lab/encoder/probe.py
```

1. The export is read-only (service key from `.env.local`). It writes `lab/data/encoder-sample.jsonl` and `encoder-jina.f32`.
2. `embed_covers.py` downloads the public cover thumbnails into `lab/data/covers/` and embeds them with frozen `openai/clip-vit-base-patch32`.
3. `probe.py` runs the multi-label linear probes, split by artist, and writes `lab/runs/encoder-probe-<date>.json`.

Needs Python with torch, transformers, numpy, Pillow and requests. **GPU note:** the installed torch is a cu126 build, which has no kernels for the RTX 5060 (sm_120), so the scripts detect that and run on CPU. A cu128+ torch wheel would enable the GPU.

**Result (2026-11-30):** cover art adds +0.018 LRAP over the artist prior on albums that break from their artist, and nothing overall. The cover branch is stopped. See `docs/TASTE_MODEL_PLAN.md` §7. The covers are also on Hoffman2 at `/u/scratch/l/linuskim/sj-encoder/` (purged after 14 days).

## text: leak-free text test (T1)

`apps/web/scripts/export-encoder-texts.ts`, then `python -I lab/encoder/embed_texts.py`, then `python -I lab/encoder/probe.py --sets prior,e5-clean,prior+e5-clean,e5-leaky,prior+e5-leaky --tag=-T1`.

## audio/ — audio branches (A1–A6; plan §8–§9)

1. `python -I lab/audio/fetch_clips.py [--subset NAME]`: Deezer preview match, up to 3 clips per album. Clips are temporary.
2. `python -I lab/audio/embed_audio.py clap|clapmusic|ast|desc [--subset NAME]`, then `--cleanup` to delete the clips.
3. `python -I lab/encoder/probe.py --audio clap,clapmusic,ast,desc --min-label 10 --tag=-audio`.
4. `python -I lab/audio/map_agreement.py --user zero`: needs `apps/web/scripts/export-taste-map-albums.ts --user=zero`.
5. `python -I lab/audio/a4_rerank.py --prepare`, then fetch + embed with `--subset audio-subset-a4`, then `python -I lab/audio/a4_rerank.py`: needs `eval-ranker.ts --dump`.
6. `python -I lab/audio/a7_break_detect.py --prepare` (and `--prepare-audit` after `apps/web/scripts/export-audit-siblings.ts`), then fetch + embed with `--subset audio-subset-sib` / `audio-subset-audit`, then `python -I lab/audio/a7_break_detect.py`: A7, audio distance to sibling albums as a break detector (plan §13–§14).
7. `python -I lab/audio/fetch_clips.py --subset audio-subset-maestaudit --refetch`, `embed_audio.py maest --subset audio-subset-maestaudit`, `python -I lab/audio/a8_maest.py --tops`, then from `../cs269-certified-labeling` `npx tsx ../music_rating/lab/audio/a8_family.mts`, then `python -I lab/audio/a8_maest.py`: A8, MAEST styles vs RateYourMusic (plan §15–§16).

`THREADS=n` caps torch threads per embedder. The scripts reconfigure stdout to UTF-8 themselves (`-I` ignores `PYTHONIOENCODING`).

## rerank/ — design C (Claude reranker), pairwise eval

`python -I lab/rerank/pairwise.py` (dry run: baselines + cost), then `--run` with an Anthropic credential (`ANTHROPIC_API_KEY` or `ant auth login`; needs `pip install anthropic`). It defaults to the 3 allowlisted users; `--users all` sends other users' rating histories to the API, so only use it once that's agreed. Inputs come from `eval-ranker.ts --dump`.

Without an API key: `--export-batches DIR` writes blind batch files and a key. Give each batch to its own fresh Claude Code subagent; a shared agent would see other batches' held-out albums. Each agent writes `DIR/answers-<k>.json` as `{"qid": ["A", 0.7]}`. Then run `--score DIR --tokens N`. Result from 2026-12-01: plan §10.

`python -I lab/rerank/listwise.py --export DIR`, then one fresh subagent per batch, then `--score DIR --tokens N`: C2, a listwise top-20 rerank with a placebo control (plan §11–§12).
