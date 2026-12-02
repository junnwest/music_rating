# Taste model: plan

Written 2026-11-30. Status: **Jun approved the A → B → C order (2026-11-30). A fails its ship gate (§6), so the hand weights stay. B's cover-art prototype is run (§7): covers add almost nothing beyond the artist prior, so the cover branch stops. The open question is whether the text signal is real or leakage.**

Companion to `TASTE_MAP_PLAN.md` (Phase 5 "taste model baseline" and Phase 7 "research track"), which this plan replaces, and `RESONANCE_PLAN.md` §2–3, whose measurements it reuses.

**Question:** which learned model of a user's taste would improve a real surface (For You, "What's here?", taste-map placement)? Jun named LoRA, diffusion / flow-matching and NLP as candidates.

**Short answer:** today's bottleneck is the amount of user data, not the model. Per-user generative models (LoRA, diffusion, flow) have nothing to train on. Two designs pay off now:
1. a small learned ranker that replaces the hand-set weights in "What's here?" and For You. It is trained on *which albums people choose to log*, not on the scores they give them;
2. a catalog-scale album encoder, trained on 840k albums rather than on users, that improves placement of untagged albums and albums that break from their artist.

An LLM reranker is a cheap third option. LoRA and flow-matching are parked, with the conditions that would bring them back.

---

## 1. What the current system actually is

Two corrections to the brief that change the plan:

- **The "co-occurrence embedding" is genre-tag co-occurrence, not user co-occurrence.** `lib/taste/genre-embeddings.json` is PPMI + truncated eigendecomposition over *tags that appear together on an album* (314k albums, 64 dims, keyed by taxonomy id; `scripts/build-genre-embeddings.ts`). An album's vector is the weighted centroid of its tags (`embeddings.ts albumCentroid`). Nothing in the stack is collaborative: no user × album factorization exists anywhere.
- **A learned per-user model already exists.** `lib/tasteMap/metric.ts` (D6) learns block weights + per-tag diagonal weights from triplets sampled off the user's arranged map, gated by leave-one-pin-out error against w = 1. It is the "learned metric on the taste-map space" that the brief mentions as a simple alternative.

Where the scoring lives today, all hand-tuned, all in Node:

| Surface | File | Scoring |
|---|---|---|
| Taste-map node features | `lib/tasteMap/features.ts` | 4 L2-normalized blocks: **tags** (TF-IDF over language-qualified taxonomy closure), **text** (pooled jina-v3, PCA ≤ 64), **graph** (Last.fm/ListenBrainz similar artists, SVD ≤ 32), **era** (decade + scene, weight 0.5). Weighted cosine. |
| "What's here?" | `lib/tasteMap/nearby.ts rankNearby` | `0.55·tag cos + 0.35·graph affinity + 0.10·prestige rank`, ×0.4 if the artist is already on the map |
| For You / world rows | `lib/taste/recommendations.ts` | per-world pools, `worldAffinity` (placement + `0.65 genre / 0.2 era / 0.15 scene`, `albumVector.ts`), −0.15 per disliked genre, slot allocation by world size × liking |
| Album placement | `lib/genres/placement.ts` + `lib/taste/artistPrior.ts` | evidence-weighted tags + artist prior (MB, Last.fm, Wikidata, iTunes, the artist's other albums) |
| Add-artist ghost | `lib/tasteMap/place.ts` | kNN barycentre (k = 5) in the user's metric |

## 2. Data inventory (prod, read-only, anon key, 2026-11-30)

Anon counts are a **lower bound**: `ratings` has a restrictive `private_account_gate`, and the taste-map tables, `pairwise_comparisons` and `spotify_connections` are owner-only, so anon sees 0 there. RESONANCE_PLAN's service-role counts from 2026-11-05 are in brackets.

**Per user**

| Signal | Where | Volume | Usable now? |
|---|---|---|---|
| Album ratings (0.5–5) | `ratings.score` | **308** public ratings, **18 raters** (≥5: 10, ≥25: 5, ≥50: 2; max 65) [289 / 13 users; zero 63, junnwest 40, one 27] | Yes, as the core. Tiny. |
| Which albums a user chose to log | same rows, read as implicit feedback | same 308, against 840k unlogged | **Yes, and stronger than the scores** (§3 A) |
| Review text | `ratings.review_text` | 32 | No (too few; people write about records they like, RESONANCE §3.4) |
| Track ratings | `track_ratings` | 94 | Not yet |
| User-arranged layouts (v2), pins, groups, learned metric | `taste_map_*` | owner-only; 3 allowlisted users (zero: 29 nodes, 9 groups) | As **eval** and per-user fine-tuning, not as bulk training |
| Pairwise (Instinct) | `pairwise_comparisons` | 0 [0] | No. Instinct is removed in code. |
| Not interested / saved | `not_interested` / `saved_releases` | 0 / 0 [3 / 1] | No |
| Follows | `follows` | 10 | No |
| Listening history | `profiles.spotify_*`, `spotify_connections` | [1 user] | No |
| Album overlap between users | — | 249 distinct rated albums; 33 rated by ≥2 users, 4 by ≥5 | Collaborative filtering is **infeasible** |

**Per album (catalog: 840,054 release groups, 114,314 artists)**

| Signal | Volume | Notes |
|---|---|---|
| Genre tags (`release_groups.genres`) | 472,012 (56%) | Unreliable on exactly the albums that break from their artist (CS269: RYM confirmed 44% there) |
| Artist genre evidence (`artists.genre_evidence`) + artist prior | most artists | MB, Last.fm, Wikidata, iTunes |
| jina-v3 1024-d (`release_groups.embedding`) | 394,325 (47%) | Text of **"title by artist. tags (year)"**, not sound. Its skill comes from the artist leaking through (RESONANCE §3.1). |
| Cover art URL | 726,975 (87%) | Never embedded. An actual second modality. |
| Similar artists (`artist_similar`) | 232 rows (only the ~116 rated artists) | Last.fm/ListenBrainz on demand |
| Year, country, language (`title_language`, `native_language`) | most | Already used (era, scene, language axis) |
| Prestige / Deezer popularity | partial | Prestige doesn't predict user scores (ρ −0.01) but is a fine popularity prior for retrieval |
| Tracklists | ~93% of albums | Unused for taste |

**Missing entirely:** audio (no previews stored, no CLAP/MERT; licensing is unresolved), scrobbles/play counts, negative feedback, a per-album "sound" descriptor, enough users for collaborative signal.

**Measured ceiling (RESONANCE §3.1, leave-one-out skill on scores):** same-artist prior 0.45 for zero, ~0 for others; jina/genre/sound from *other artists* ≈ 0 for everyone. **Predicting the score a user gives a new artist is not learnable from today's data.** Any design whose metric is held-out rating RMSE will lose to "user mean + same-artist prior", so none of the designs below uses it as the main metric.

## 3. Designs, ranked by value per effort

### A. Learned "what will I log next" ranker (recommended first)

**Idea.** Replace the hand-set weights in `rankNearby` and `worldAffinity` with weights learned from implicit feedback: *which catalog albums did this user choose to rate*, against sampled catalog albums they didn't. Liked-vs-disliked among logged albums is nearly random (§2), but logged vs not logged is strongly structured: language, world, era, artist graph. That is what a recommender has to get right.

**Model.** Logistic / pairwise (BPR) ranker over features that already exist, computed per (user, candidate):
`tag cos to the user's profile, graph affinity, era affinity, scene share, language match, same-artist flag + shrunk same-artist mean, prestige/popularity rank, artist-already-on-map`
- ~10 global weights shared across users (pooled: 308 positives × ~50 sampled negatives each ≈ 15k rows);
- an optional per-user offset on the 4 block weights, shrunk toward the global ones (ridge / empirical Bayes). The existing D6 metric does this for map geometry; this does it for retrieval.
- Optionally add score as a sample weight (log the albums you'd rate ≥ 3.5 higher) once the unweighted version wins.

This is a two-tower in spirit with fixed towers (the existing blocks) and a learned head. A full two-tower with learned item embeddings would overfit 308 positives.

**Offline metric.** Leave-one-out per user: hide one logged album, rank it among the candidates the live code would actually generate for that user plus 500 sampled catalog albums (stratified by language). Report **Recall@20 and NDCG@20**, in two slices:
- *all held-out albums*;
- **cross-artist**: the held-out album's artist has no other rating by that user (the parent-echo lesson: a model that just learns "same artist" looks good and is useless for discovery).

**Baselines it must beat:** (1) popularity/prestige rank within language; (2) the current hand-weighted `rankNearby` score; (3) the current `worldAffinity`. Ship only if it beats (2) and (3) on the cross-artist slice with a bootstrap interval clear of zero.

**Where / cost.** Node, `lib/taste/ranker.ts` + a weights JSON (like `genre-embeddings.json`). Training is a few thousand gradient steps in Node, seconds, run as a script; no Python and no GPU. Serving cost is zero (same features, different weights).

**Smallest prototype (the first step, §5).** A read-only script `scripts/eval-ranker.ts` that builds the leave-one-out sets for zero, junnwest and one (service key from env), computes baselines (1)–(3), fits the logistic head, and prints the table. About one session.

**Expected outcome, honestly.** A modest win on the all-albums slice is likely (learned language/graph balance). The cross-artist slice may tie. If it does, the weights still replace guesses with measured ones, and the harness becomes the gate for B and C.

### B. Catalog-scale multimodal album encoder (biggest coverage win, more effort)

**Idea.** Users are few; albums are 840k. Learn a better *album* representation from the catalog itself, so placement, "What's here?" and A's features improve for every user at once. This is where "multimodal" pays: covers (87% coverage) are a real second modality, and jina-on-title is not.

**Model.** Frozen encoders + a small trained head (no fine-tuning first):
- inputs: cover-art embedding (CLIP/SigLIP ViT-B, frozen), jina-v3 (existing), artist-prior vector, year/country/language;
- target: the album's **taxonomy closure** (multi-label over 304 nodes) on tagged albums, plus a contrastive term pulling albums by graph-similar artists together;
- output: (1) a 64-d album embedding as a 5th block in `features.ts`, (2) predicted tags for the ~368k untagged albums, **gated by a confidence check** (the CS269 result: a cheap model behind a check beats a costly agent on net gain). Only above-threshold predictions are written, as a new `release_genres` source with lower trust than MB/Last.fm.

**Offline metric.** Tag prediction mAP / precision@threshold on held-out tagged albums, **reported separately on artist-breaking albums** (album tags ≠ artist prior). Baseline: the **artist prior alone** (`placement.ts` with no album tags). On the artist-breaking slice, catalog tags are themselves only ~44% right, so spot-check 100 predictions by hand (or against RYM) instead of trusting the held-out tags as gold. Downstream check: does the new block raise A's cross-artist Recall@20?

**Where / cost.** A `lab/` Python sidecar, offline, never deployed (TASTE_MAP_PLAN D9). Embedding 727k covers with a ViT-B is a one-off GPU job (a few hours on one GPU; Hoffman2 or a rented GPU, or ~a day on CPU). The head is a small MLP trained in minutes. Artifacts written back: a 64-d vector per album (`halfvec(64)`, ~110 MB; or stored only for albums near users' maps) and gated tag predictions. Node serves them with no new runtime dependency.

**Smallest prototype.** 20k albums: 10k tagged with artist-consistent tags, 10k artist-breaking. Embed covers on CPU, then a linear probe on [cover ⊕ jina ⊕ artist prior] vs artist prior alone. If cover + jina adds nothing on the artist-breaking slice, stop. Covers are then a weak proxy for sound and the next step is audio (licensing first).

**Where LoRA would fit.** Only here, at catalog scale: LoRA-tune the vision/text encoder on 472k tagged albums *if* the frozen linear probe plateaus. Never per user.

### C. LLM reranker and explainer over the user's own history (cheap, uncertain value)

**Idea.** For the final 20 candidates of A, ask Claude to rerank them and write the "why" line, few-shot on the user's ratings, notes and map groups (names only, no catalog dumps). Cached per (user state hash, candidate set). This is the NLP option that fits today's text: 32 reviews are far too few to train on but enough to condition on.

**Offline metric.** Pairwise accuracy on held-out logged-vs-sampled pairs and on held-out high-vs-low ratings of the same user, against A alone. Expect ~chance on the score pairs (RESONANCE §3.1); the useful part may only be the explanation text, which needs a human judgment by Jun, not a metric.

**Where / cost.** Node route calling the Anthropic API, a few cents per refresh, behind Redis. API key from env. Prototype: 30 held-out pairs for zero through a script, scored against A.

### Parked, with the conditions to revisit

| Candidate | Why not now | Revisit when |
|---|---|---|
| **Per-user LoRA** (taste critic) | ≤ 65 labels per user, 32 review texts. A few-shot prompt (C) is the baseline it must beat and won't be beaten at this n. | A user has ≥ 500 ratings with notes, and C has measurable held-out skill to improve on |
| **Diffusion / flow-matching over the map** ("where is my next album?") | With 29–60 points per user it is a density estimate. KDE or a GMM on the map (already used by the contour-ink style) does the same job and is the baseline. A flow can't beat it at this n and costs a Python serving path. | ≥ 5k active users, so a *conditional* flow (user embedding → album-space density) can be trained across users |
| **Matrix factorization / collaborative filtering** | 33 albums rated by ≥ 2 users. No overlap to factorize. | ~10× users and the ≥ 2-rater share > 30% of ratings |
| **Audio models (CLAP / MERT)** | No stored audio; preview licensing is unresolved | Licensing is settled; then it slots into B as another frozen encoder |
| **Learning to predict scores** | Not identifiable today (§2 ceiling) | R1 self-report labels exist (RESONANCE_PLAN) |

**The cheapest data lever is not a model:** ask for implicit signal that A can use at once, for example a "not for me" swipe on "What's here?" and For You cards (explicit negatives), and Spotify/Last.fm history import (positives at scale). Each 10× in logged albums matters more than any choice above.

## 4. Decisions for Jun

1. Agree A → B → C order (and parking LoRA/flow), or re-rank.
2. A uses the **service key read-only** in a script to see private-account and taste-map rows (anon sees a lower bound). OK?
3. B needs a one-off GPU run over cover images. Hoffman2, a rented GPU, or a slow CPU run?
4. Should a "not for me" button on suggestion cards (negatives for A) go on the roadmap?

## 5. First prototype step (after sign-off)

`apps/web/scripts/eval-ranker.ts`, read-only:
1. Load zero/junnwest/one ratings and, per user, the candidate pool the live code builds (reuse `nearby.ts` / `recommendations.ts` loaders; no writes).
2. Leave-one-out: for each logged album, a candidate set = live pool ∪ 500 language-stratified catalog samples, minus the user's other logged albums.
3. Score with popularity, `rankNearby` weights and `worldAffinity`, then fit the logistic head on the other users + the user's remaining albums.
4. Print Recall@20 / NDCG@20, all vs cross-artist, with bootstrap intervals. Save to `apps/web/scripts/data/ranker-eval-<date>.json`.

Ship gate: beats the current weights on the cross-artist slice. Otherwise keep the hand weights, log the result here, and move to B's prototype.

## 6. Result of A (2026-11-30)

`apps/web/scripts/eval-ranker.ts` (read-only, service key; 26 min). Raw numbers: `apps/web/scripts/data/ranker-eval-2026-11-30.json`.
13 users with ≥ 5 ratings, **397 held-out albums** (145 cross-artist), ~990 candidates each (live graph + tag pools, unrated albums by rated artists, 300 random catalog albums). **Chance R@20 ≈ 0.02.**

| Slice | popularity | nearby (live) | worlds (live) | learned | learned, no same-artist features |
|---|---|---|---|---|---|
| all · R@20 / NDCG@20 | 0.040 / 0.019 | 0.030 / 0.013 | 0.081 / 0.028 | **0.254 / 0.129** | 0.098 / 0.039 |
| cross-artist · R@20 / NDCG@20 | 0.048 / 0.016 | **0.083 / 0.035** | 0.076 / 0.038 | 0.000 / 0.000 | 0.069 / 0.019 |

Ship gate (NDCG@20, cross-artist, 90% bootstrap): learned − nearby [−0.055, −0.018]; learned-nosame − nearby [−0.037, 0.001]. **Fails.**

What it says:
- **The learned win is all "same artist".** Its biggest weight is how many albums by that artist you've already rated. That's real (it's what you log next), but "From Your Taste" already covers it, and it buries every new-artist album (cross-artist R@20 = 0).
- **On new artists nothing beats the live hand weights, and nothing is far from chance.** `nearby` reaches 4× chance (R@20 0.083); re-weighting the same tag / graph / era / prestige features does not improve it. The features themselves can't tell the album a user logged from the hard negatives the live pools retrieve, which matches RESONANCE §3.1.
- **Sampling-bias warning for any future learned head:** the fit gives the listener graph a *negative* weight and "untagged" a positive one. That's because the negatives were retrieved by graph and tag overlap, so those features mark negatives. A head trained on retrieved negatives learns the retriever, not the user. The fix is to train against random negatives only, or to correct for retrieval propensity.
- zero's own numbers: 64 albums, but only 9 cross-artist (zero rates many albums per artist), so zero's cross-artist slice is too small to read.

**Decision per §5:** keep the hand weights in `rankNearby` / `worldAffinity` and change no code. The bottleneck is the album representation, so **B goes next**. Its downstream check is this same harness: B passes only if a cover + text block raises the cross-artist R@20 of `nearby` above 0.083.

## 7. Result of B's prototype (2026-11-30)

**Pipeline** (all offline, nothing deployed):
- `apps/web/scripts/export-encoder-sample.ts` (read-only) → `lab/encoder/embed_covers.py` → `lab/encoder/probe.py`. See `lab/README.md`.
- Raw numbers: `lab/runs/encoder-probe-2026-11-30.json`.

**Sample:** 20,000 tagged albums/EPs with covers from 3,028 random artists (≤ 8 each); 16,688 have both a cover embedding and jina.
- **Labels:** taxonomy closure of the album's own tags (242 labels with ≥ 20 albums).
- **Artist prior:** computed WITHOUT the album, over MB, Last.fm, Wikidata, iTunes and the artist's other albums.
- **Split:** by artist, 60/20/20; regularisation picked on the validation split.
- **Breaking slice:** an album breaks from its artist when none of its own genres is near a main prior genre. That's only **4.1%** of albums (813 of 20k; 124 in test). At the family level it's 3.2%. Catalog tags mostly echo the artist, which fits the CS269 finding that tags are least reliable exactly there.

**Covers:** CLIP ViT-B/32 (frozen) on 250-px thumbnails.
- 18.3k of the covers were fetched from the Hoffman2 DTN with curl (25 min). Locally it ran at 0.7/s (CAA is served by archive.org).
- Embedded on CPU here (7 min). The installed torch is a cu126 build, which has no kernels for the RTX 5060.

| LRAP | all (3,339) | breaking (124) |
|---|---|---|
| artist prior as-is (baseline) | **0.840** | 0.396 |
| probe on prior | 0.821 | 0.445 |
| cover alone | 0.553 | 0.463 |
| prior + cover | 0.816 | 0.464 |
| jina alone ⚠ leaky | 0.809 | 0.835 |
| prior + jina ⚠ leaky | **0.882** | 0.739 |
| prior + cover + jina ⚠ leaky | 0.880 | 0.718 |

Breaking slice, 90% bootstrap: prior+cover − prior **+0.018 [+0.001, +0.036]**; prior+jina − prior +0.293 [+0.255, +0.332].

What it says:
- **Cover art is a weak genre signal.** Alone it beats chance (0.553 overall) but is far below the artist prior, and added to the prior it gains +0.018 on breaking albums and nothing overall. Its "new label" picks at p ≥ 0.7 are right only 36–49% of the time, so it's useless for the gated tag fill. **Per §3 B's stop rule, the cover branch stops:** no 5th map block, and no LoRA on the image encoder.
- **jina looks strong but can't be trusted here.** Its input text is `title by artist. genres`, the album's own tags at embedding time, so it partly reads the answer. The by-artist split rules out artist memorization, not label leakage. On untagged albums (the 44% the fill is for), jina's text has no genres, so this number says nothing about that use.
- The artist prior used as-is beats a linear probe on it overall (0.840 vs 0.821). The prior is already a good genre model for albums that follow their artist. The problem is the 4% that don't, and there only the (leaky) text moves anything.

**Next options (Jun to choose):**
1. **Leak-free text test:** re-embed `title by artist` (no genres) for the same 20k with a local multilingual encoder (or jina via the API; `JINA_API_KEY` is not in this device's `.env.local`), then rerun the probe. Cheap (one run). It decides whether text helps the untagged / breaking albums at all.
2. **Audio:** the only real sound signal, gated on preview licensing (TASTE_MAP_PLAN Phase 7 item 6).
3. **Move to C** (Claude reranker/explainer), which needs no new album signal.

## 8. Overnight branches: pre-registration (written 2026-12-01, before any audio was fetched or any new probe was scored)

Jun approved running these overnight ("continue to end. I approve all"; audio branches relayed from the CS269 session). Each branch has a fixed gate. Results go in §9.

**Common protocol.** This is the same probe as §7 (`lab/encoder/probe.py`): multi-label logistic probes, split by artist (seed 0), with L2 picked on the validation split.
- **Primary metric:** LRAP on the test albums whose own genres break from their artist (`breakingGenre`).
- **Gate:** `prior + X − prior` has a mean of at least **+0.05** and a 90% bootstrap interval that excludes 0. Covers got +0.018, which this gate deliberately calls "too small to matter".
- **Guard:** the all-albums LRAP may not drop by more than 0.01.

| Branch | Feature X | Albums | Notes |
|---|---|---|---|
| T1 | e5-base text of `title by artist` (no tags) | all 16,688 | the leak-free text test; `e5-leaky` is run alongside only to size the leak, and is not gated |
| A1 | CLAP `laion/clap-htsat-unfused` audio, mean of up to 3 Deezer previews | audio subset | the CS269 kNN result (59.9% family accuracy vs 27% majority, excluding same-artist neighbours) motivates it |
| A2 | AST (`MIT/ast-finetuned-audioset-10-10-0.4593`) pooled embedding | audio subset | stands in for MERT-v1-95M: MERT needs `trust_remote_code`, which this run does not execute; AST is native in transformers and trained on AudioSet, including music genres |
| A3 | music CLAP `laion/larger_clap_music` in a pinned older transformers venv | audio subset | only if the venv works; its text tower is broken under transformers 4.57 |
| A5 | hand-made descriptors (RMS energy, spectral centroid / bandwidth / rolloff / flatness, zero-crossing rate, MFCC mean+sd, onset-based tempo) | audio subset | cheap baseline that A1–A3 should beat |
| A6 | eval only: does audio distance agree with zero's arranged map? | zero's albums with audio | Spearman between pairwise audio cosine distance and map distance, with a 1,000-permutation test (p < 0.05). Compared with the tags block. |
| A4 | the best passing audio block added to `nearby` in the ranker harness | — | **run only if A1–A3 pass**; must beat cross-artist R@20 0.083 |

**Audio subset.** From the 16,688 albums with cover + jina: all `breakingGenre` albums plus random others (seed 5), 3,000 in all. Previews come from the Deezer public API: artist and title must match after normalisation; up to 3 tracks per album (first, middle, last); 30-s previews.
- Clips are kept only until every embedder has run, then deleted. Only vectors are stored.
- Probes for A1–A5 run on the subset albums that have audio, and compare against `prior` on those same albums.
- **Caveats, whatever the result:** Deezer coverage (the CS269 run matched 57%, fewer for Hangul titles), and preview licensing for any production use.

**A4 pre-registration (added 2026-12-01 ~02:00, after A2 passed and before any A4 audio was fetched).** AST is the only audio block that passed, so it's the one tested downstream.
- **Rescoring set:** in each ranker group, the top 100 candidates by the live `nearby` score, plus the held-out album.
- **Score:** `nearby + w · z(audioAff)`.
  - `audioAff` is the cosine between a candidate's AST vector and the user's profile: the mean AST vector of their rated albums, excluding the held-out album.
  - A candidate without audio gets the user's median `audioAff`.
  - `z` standardises within the group.
- **Choosing w:** from {0, 0.05, 0.1, 0.2, 0.4}, picked on the same-artist groups only.
- **Evaluation:** on the cross-artist groups.
- **Gate:** cross-artist R@20 above `nearby`'s on the same groups and candidate sets, **and** an NDCG@20 difference whose 90% bootstrap interval excludes 0.

## 9. Overnight results (2026-12-01), ranked

Raw numbers: `lab/runs/encoder-probe-2026-12-01-T1.json`, `encoder-probe-2026-12-01-audio.json`, `map-agreement-{zero,junnwest}.json`, `a4-rerank-*.json`. Gates are the ones pre-registered in §8.

| Rank | Branch | Result | Gate |
|---|---|---|---|
| 1 | **A2 AST audio** (AudioSet-trained, middle 10 s per preview) | breaking LRAP prior+AST − prior **+0.068 [+0.035, +0.103]**; all-albums +0.009 | ✅ **pass** |
| 2 | A1 CLAP audio (`clap-htsat-unfused`) | +0.048 [+0.012, +0.089]; all-albums +0.009 | ❌ mean just under +0.05 (the interval excludes 0) |
| 3 | A5 hand-made descriptors (50-d) | +0.028 [+0.005, +0.052] | ❌ |
| 4 | A3 music CLAP (`larger_clap_music`) | +0.013 [−0.011, +0.034] | ❌ |
| 5 | T1 leak-free text (e5, `title by artist`) | +0.017 [−0.001, +0.035] on 16.7k albums; +0.007 on the audio subset | ❌ |
| — | A6 audio vs the arranged map | zero ρ = 0.41 (p = 0.001, 21 artists); junnwest ρ = 0.38 (p = 0.011, 14 artists). Tags ρ = 0.67 / 0.49; audio given tags (partial) 0.05 / 0.23 | ✅ pass as pre-registered (p < 0.05), but audio adds little beyond tags for zero |
| — | A4 AST in `nearby` (downstream) | 115 cross-artist groups (held-out album has audio in 63): R@20 **0.061 vs 0.096** for `nearby` alone; NDCG@20 0.019 vs 0.039, difference [−0.044, +0.002]. Every w > 0 lowers R@20 | ❌ **fail** |
| — | C (Claude reranker) | run later on 2026-12-01 through Claude Code subagents (§10): cross-artist pairwise accuracy **0.732 [0.625, 0.821]** vs learned-nosame 0.589, worlds 0.509, nearby 0.429 (56 pairs, 3 allowlisted users) | no gate was pre-registered; see §10 |

**Audio subset facts.**
- **Deezer coverage:** 1,662 of 3,000 albums matched with ≥ 1 preview (55%; 1,228 had no match, 110 no preview), including 329 of 646 breaking albums. 4,653 clips in all, deleted after embedding. Only vectors are kept.
- **Probe size:** 1,007 train / 329 val / 326 test albums (64 breaking in test), 103 labels with ≥ 10 albums. Small: intervals are wide.

**How to read it.**
- **Audio carries album-level genre signal that the artist prior lacks, and the AudioSet model carries the most.** AST is the only block over the bar. CLAP gets most of the way there, which matches the CS269 kNN finding.
- **Caveat on the baseline:** on this smaller subset the probe trained on the prior underperforms the raw prior on all albums (0.748 vs 0.807). The gate compares against the trained probe, as pre-registered. Against the raw prior, prior+AST is behind on all albums (0.757 vs 0.807) and ahead on breaking albums (0.572 vs 0.497). Read it this way: **audio helps exactly where the artist prior is wrong, and nowhere else yet.** A product rule would use the raw prior unless the album looks like it breaks.
- **Music CLAP:** under transformers 4.57 its audio tower loads every weight (no missing or unexpected keys), but its vectors are nearly collinear (mean pairwise cosine 0.94 vs 0.62 for the general CLAP), and it underperforms. The pinned-venv run was skipped: the weights load fine, so the venv would only matter for the text tower, which this probe doesn't use.
- **MERT was not run:** it needs `trust_remote_code`. AST stood in for it.
- **jina's §7 lead is leakage, now measured.** The same e5 encoder gets +0.46 with the tags in the text and +0.017 without them.
- **Open caveats for any production use:** Deezer coverage (55% here; worse for Hangul titles per CS269) and preview licensing.

**A4 notes.**
- **Coverage:** audio for 810 of the 1,252 candidate and history albums (Deezer).
- **Tuning was degenerate:** on same-artist groups, `nearby` puts the held-out album outside the top 20 almost always (its ×0.4 on-map factor), so every w scored 0 there except 0.4. w = 0.4 was picked as pre-registered.
- **Not the tuning's fault:** on the cross-artist groups, every w > 0 is worse than w = 0, so a better-tuned w wouldn't have rescued it.
- **Reading:** a user-level "sounds like your albums" centroid pulls the ranking toward the user's sonic average, but the held-out new-artist album is usually not average. Audio is useful as album evidence (genre placement, A2), not as a taste centroid for retrieval.

**Bottom line for the morning.**
1. Of everything tried, only audio, specifically AST, gives album-level signal that the artist prior lacks, and only on the ~4% of albums that break from their artist.
2. It does not improve recommendations when used as a taste centroid (A4).
3. The next sensible step is a **placement-side** use: run AST only when an album's tags disagree with its artist prior (or it has none), and use it to propose genre tags behind a confidence gate (the CS269 certified-labeling pattern). Measure it as precision of the new tags.
4. Before any production use: Deezer coverage (55%) and preview licensing.
5. C (Claude reranker) was run later the same day; see §10.

## 10. C run through Claude Code subagents (2026-12-01)

Jun: "just run it with agents and monitor token". With no API key on this PC, the questions went to Claude Code subagents (Opus 5.5, the model `pairwise.py --run` would use) instead of the Messages API. Raw numbers: `lab/runs/rerank-pairwise-agents-2026-12-01.json`.

**Protocol.**
- `pairwise.py --export-batches DIR` wrote the same 150 pairs (seed 3; users zero, junnwest, one) as 16 blind batch files of ≤ 10 questions, one user per batch. The answer key stayed in `DIR/key.json`.
- Each batch got its own fresh subagent, told to read only its batch file, and to run no code. A shared agent would have seen other batches' histories, which contain their held-out albums.
- Each batch's history drops **every** album held out in that batch, not only the question's own. Otherwise question 2's history would give away question 1's answer. So histories are up to 10 albums shorter than in the API protocol.
- `pairwise.py --score DIR` graded the answers. All 150 were answered and parsed.

**Result** (pairwise accuracy, chance 0.5; 90% bootstrap interval):

| Slice | n | Claude | learned-nosame | worlds | nearby | popularity |
|---|---|---|---|---|---|---|
| cross-artist | 56 | **0.732** [0.625, 0.821] (Brier 0.169) | 0.589 | 0.509 | 0.429 | 0.357 |
| all | 150 | 0.867 [0.820, 0.913] (Brier 0.109) | 0.633 | 0.610 | 0.327 | 0.437 |

**Tokens.** 954,254 subagent tokens in all, about 59.6k per agent. Nearly all of that is Claude Code's fixed per-agent context; each batch file is only about 2–3k tokens. The same questions through the API were estimated at about 216k input tokens (~$2). Through agents the run used no API key and ran on the plan, at about 4× the tokens.

**How to read it.**
- **The cross-artist row is the one that counts.** The "all" row is inflated: negatives are never by an artist the user rated, so a same-artist question is solved by "pick the artist in the history".
- **On cross-artist pairs Claude beats every baseline,** including design A's learned head. Its interval's lower bound (0.625) is above learned-nosame's 0.589. It is also not picking the famous album: popularity scores 0.357 here, so the logged album is usually the *less* popular one.
- **Caveats:**
  - No gate was pre-registered for C, so this is exploratory.
  - n = 56 from three developer accounts.
  - Claude knows these albums from pretraining. Some of the win may be telling a plausible listen from a random catalog filler, rather than taste.
- **Pairwise is not ranking.** A pair against one random pool album is far easier than putting the logged album in a top 20 (`nearby` scores 0.429 here but 0.096 R@20 in A4).

**Next step, if Jun wants it (pre-register first):** **C2**, a listwise rerank of `nearby`'s top 20 for the same cross-artist held-out groups. Gate: R@20 above `nearby`'s on the same groups, and an NDCG@20 difference whose 90% interval excludes 0, as in A4. It can run the same way, one subagent per group batch, or through the API once a key exists.

## 11. C2 pre-registration: Claude as a listwise reranker (written 2026-12-01, before any C2 run)

Jun: "Yes, run C2". Script: `lab/rerank/listwise.py`. It runs through Claude Code subagents, the same way as §10.

**Groups and candidates.**
- **Groups:** the 61 cross-artist held-out groups of the 3 allowlisted users (one 31, junnwest 21, zero 9), from `eval-ranker.ts --dump`.
- **Candidate list:** `nearby`'s top 100 plus the logged album, the same set A4 used. The order is shuffled, and Claude sees title and artist only, without scores.
- **Known weakness of this set:** in 53 of the 61 groups the logged album is not in `nearby`'s top 100; it is added to the list. That gives `nearby` an R@20 of only 3/61 here, and lets any content-aware judge spot an "outsider".

**Placebo control.** Each list also gets one placebo: an album another allowlisted user logged, not by an artist this user rated, and not among the candidates. It is a real listen, but not this user's.

**Protocol.**
- One user per batch, at most 8 groups per batch.
- The batch's history drops every album held out in that batch.
- One fresh subagent per batch returns its top 20, best first.

**Gates.**
- **Primary (A4's rule):** Claude's R@20 is above `nearby`'s on the same groups, **and** the 90% bootstrap interval of the NDCG@20 difference excludes 0.
- **Control:** Claude's top-20 hit rate for the logged album minus its hit rate for the placebo has a 90% bootstrap interval that excludes 0.
- **Reading:**
  - Primary and control both pass: Claude ranks taste, not just outsiders.
  - Primary passes and control fails: Claude is mostly spotting outsiders.
  - Primary fails: C stays an explainer/pairwise idea only.

## 12. C2 result (2026-12-01): passes the primary gate, fails the control, so it is mostly spotting outsiders

Raw numbers: `lab/runs/rerank-listwise-agents-2026-12-01.json`. 9 fresh subagents (Opus 5.5) answered all 61 groups, using **657,004 subagent tokens** (about 73k per agent; batches held about 10k tokens of content each).

| Measure (61 cross-artist groups) | Claude | `nearby` |
|---|---|---|
| R@20 for the logged album | **0.869** | 0.049 |
| NDCG@20 | 0.621 | 0.020; difference [+0.528, +0.672] |
| R@20 for the **placebo** (another allowlisted user's logged album) | 0.836 | — |
| logged − placebo hit rate, 90% interval | [−0.049, +0.115] | — |

- **Primary gate: pass. Control: fail.** By the reading pre-registered in §11, Claude is mostly spotting outsiders, not ranking taste. Both injected albums, the real one and the placebo, land in its top 20 about 85% of the time.
- **Why:** the 100 pool candidates are nearly the same list in every question of a user's batch, so an album that appears in only one question stands out. One agent said so in its report: it ranked the question-only albums first. Within one list, an injected album also tends to look unlike the pool.
- **Exploratory (not a gate):** within the top 20, Claude put the logged album above the placebo in 34 of 61 groups (4 ties), 0.59 head-to-head. That is close to what the pairwise C run found against weaker decoys, and on 61 groups it is not distinguishable from 0.5.
- **What it does not say:** whether Claude would reorder `nearby`'s *real* top 20 better. This dump can't test that, because the logged album is in `nearby`'s top 20 in only 3 of the 61 groups.

**Implication for the C line.**
1. The sampled-candidate protocol (inject the positive into a fixed pool) cannot evaluate a content-aware judge. The §10 pairwise figure (0.732) may carry part of the same effect, because its negatives are pool albums too.
2. A fair test needs negatives that are drawn like the positive: for example, other users' logged albums matched on popularity, which is what the placebo did. Against those, Claude is at about 0.59.
3. **Recommendation:** C stays parked as a ranker. If it comes back, it should be as the explainer from §3 ("why this album"), judged by Jun, not by a recall metric.

## 13. A7 pre-registration: can audio *detect* that an album breaks from its artist? (written 2026-12-02, before any sibling audio was fetched or any distance scored)

The CS269 session relayed Jun's approval ("yes"). This is the gate §9 asks for: "raw prior unless the album looks like it breaks". The CS269 zero-shot rule "CLAP genre vote ≠ artist family" failed as a detector: it fired on 85.5% of deviant and 80.6% of typical albums. So A7 names no genres; it measures how far an album *sounds* from the artist's other albums.

**Data.**
- **Albums:** the 1,662 albums of the §9 audio subset that have AST vectors.
- **Siblings:** the other albums/EPs by the same artist in the 20k design-B sample. Up to 5 new ones per artist are fetched, and subset albums by the same artist count too.
- **Fetch and embed:** the same Deezer rules as A1–A5 (`fetch_clips.py`: normalised title and artist match, ≤ 3 previews) and the same AST embedding (middle 10 s, mean over clips). Clips are deleted after embedding; only vectors are kept.
- **Qualifying albums:** those with **≥ 2 siblings with audio**. The count is reported.
- **Label:** `breakingGenre` from `export-encoder-sample.ts`.

**Scores** (vectors L2-normalised):
- **raw** = 1 − cos(album, mean of its siblings).
- **norm** = raw ÷ the artist's own spread. The spread is the mean, over siblings, of each sibling's distance to the mean of the other siblings. It needs ≥ 2 siblings, and keeps varied artists from false-alarming.

**Metrics.**
- AUC for breaking vs not, with a bootstrap over **artists** (an artist's albums share siblings).
- Precision when the top 10% by score are flagged, against the base rate.
- For context, not a gate:
  - Random is 0.5.
  - The catalog-tag flag defines the label, so it has no AUC. Its trustworthiness is the RYM confirmation rate from CS269: 44% of breaking catalog tags confirmed.

**Gate.** At least one of raw and norm has AUC ≥ 0.70 **and** a 95% bootstrap lower bound > 0.60. The interval is 95% rather than 90% because two scores get a try.

**Independent check (reported, not gated).**
- The CS269 RYM-audit albums with a RYM family (n ≤ 39).
- Label "truly breaks" = RYM family ≠ artist family (`results/audit-rym.md` table, `data/audit-key.json`).
- Their siblings are fetched the same way (read-only export of up to 5 other albums/EPs per artist).
- Report AUC with its interval and the n that qualify.

**If the gate passes:**
- Product rule: use the raw prior, except for albums whose score is above the top-10% threshold, which get the prior+AST probe.
- Measure it in LRAP on all probe-test albums, against the raw prior.

## 14. A7 result (2026-12-02): fails the gate; audio distance from the artist's other albums barely detects a break

Run exactly as pre-registered in §13 (commit 02cc30e). Results in `lab/runs/a7-break-detect-2026-12-02.json`; script `lab/audio/a7_break_detect.py`.

**Coverage.**
- Siblings: 4,975 albums fetched for 1,118 artists; 3,543 matched on Deezer, 3,501 embedded with AST.
- Qualifying (≥ 2 siblings with audio): **1,515** of the 1,662 subset albums, from 982 artists; 299 breaking (base rate 0.197).

**Main set (gate).**

| score | AUC | 95% CI (artist bootstrap) | precision at top 10% | recall at top 10% | pass |
|---|---|---|---|---|---|
| raw | **0.576** | [0.534, 0.617] | 0.303 (base 0.197) | 0.154 | no |
| norm | 0.551 | [0.513, 0.586] | 0.204 | 0.104 | no |

Neither reaches AUC 0.70, and neither 95% interval reaches 0.60 even at its top. **Gate fails.** Raw is above chance (lower bound 0.53), but flagging the top 10% gives only 30% precision. That is below the catalog-tag flag's 44% RYM confirmation from CS269, which is not a fair comparison (different reference standard), but it shows the audio score is no better a trigger. Normalising by the artist's own spread made it worse.

**Independent check (CS269 RYM audit, reported only).**
- 39 audit albums have a RYM family; **18 qualify** (album and ≥ 2 siblings with Deezer audio); 9 truly break.
- raw AUC 0.765, 95% [0.475, 1.000]; norm 0.358, 95% [0.089, 0.650].
- n = 18 is too small to separate either from chance, and the two scores disagree in direction, so this neither rescues nor contradicts the main result.

**Product rule.** Not measured: the pre-registration runs it only if the gate passes.

**Takeaway.** AST helps *place* an album once we know it breaks (§9: +0.068 LRAP on breaking albums), but cannot tell us *which* albums break. Distance from the sibling mean mixes genuine genre breaks with ordinary within-artist variation (live albums, remasters, side projects, production changes). The §9 bottom line ("AST-backed tag proposals behind a confidence gate") still needs a trigger; audio distance is not it. Remaining options: trigger on catalog-tag disagreement with the artist (44% confirmed) and use AST only to rank the proposed tags, or drop the gate idea.

Clips deleted after embedding; only vectors kept (gitignored).

## 15. A8 pre-registration: MAEST (Discogs styles from audio) against RateYourMusic (written 2026-12-02, before any MAEST clip was fetched or scored)

The CS269 session relayed Jun's approval ("sure, try that, against rym tags"). A7 failed, and AST's AudioSet labels are too coarse for genre. MAEST (`mtg-upf/discogs-maest-30s-pw-129e`, CC BY-NC-SA, research use only) is the AST architecture trained to predict 400 Discogs genre---style labels from 30 s of 16 kHz audio. It is used as is, with **no training and nothing tuned on these albums**.

**Model and inputs.**
- Loaded as `ASTForAudioClassification`. The model's custom feature extractor (`feature_extraction_maest.py`: 96-bin slaney mel, n_fft 512, hop 256, log10(1 + 10⁴·x), pad/truncate to 1,876 frames, normalise (x − 2.0676) / (2 × 1.2683)) was read and is re-implemented in `embed_audio.py`, so no remote code runs.
- Each Deezer preview (≈ 30 s) is used whole. Same fetch rules as A1–A7 (`fetch_clips.py`, normalised title and artist match, ≤ 3 previews). The A7 clips were deleted, so previews are fetched again; earlier "no match" results stand.
- Per clip: sigmoid of the 400 logits (the model is multi-label) and the 768-d pooled embedding. Album = mean over clips. Clips are deleted afterwards.
- A style's name is the part after `---` (e.g. `Rock---Shoegaze` → `Shoegaze`).

**MAEST family.** The top 5 styles by album probability, in order, go through the same mapping as the RYM family in CS269 (`src/audit-rym.ts`): sillajuku's `chooseWorld` with these names as the album's only genres (the `agent` source, no artist evidence). No family → counted as wrong in (a) and left out of (c), with the count reported.

**Data.** The CS269 audit albums (`rym-audit.jsonl`, 49 found on RYM; `audit-key.json`). Of these, 27 have RYM primary genres and a Deezer match, so n is about 25 for (a) and (c). Every metric states its n.

**Metrics** (Wilson 95% intervals for rates; paired bootstrap over albums for differences):
- **(a) Family accuracy.** Share where the MAEST family equals the RYM family, on albums with a RYM family and audio. On the same albums, two baselines: the artist family, and the catalog-tag family (`truthFamily`; 17/39 overall).
- **(b) Tag overlap.** On albums with RYM primary genres and audio: share where any RYM primary genre appears among MAEST's top 5, and top 10, style names. Names are compared after lowercasing and removing everything but letters and digits. Also reported: how many distinct RYM primary genres in the audit have a same-name Discogs style at all.
- **(c) Break detection.** Among albums with a RYM family, audio and a MAEST family: rate of MAEST family ≠ artist family where RYM ≠ artist ("truly breaks"), minus the same rate where RYM = artist. Zero-shot CLAP in CS269 had 85.5% vs 80.6% (gap 4.9 points).

**Reading (fixed now).**
- **(a) passes** if MAEST's accuracy is above the artist-family baseline on the same albums. It is **clear** if the paired bootstrap 95% lower bound of the difference is above 0; otherwise it is **suggestive**.
- **(c) passes** if the gap is ≥ 20 points.
- With n ≈ 25, a pass means "worth the larger test", not a product decision.

**Secondary (only after (a)–(c) are reported).** Rerun A7 with MAEST on the same 1,515 qualifying albums and siblings, same `breakingGenre` label and same gate (AUC ≥ 0.70, 95% lower bound > 0.60). Two scores: Jensen–Shannon distance between the album's style distribution and the sibling mean (the sigmoid outputs renormalised to sum to 1), and 1 − cosine in the embedding space. The bootstrap is clustered by artist, as in §13.

## 16. A8 result, RYM part (2026-12-02): MAEST hears the style but its family mapping fails both readings

Run as pre-registered in §15 (commit c957725). Results: `lab/runs/a8-maest-rym-2026-12-02.json`; scripts `lab/audio/a8_maest.py`, `lab/audio/a8_family.mts`. MAEST ran on CPU; 31 of the 59 audit albums matched on Deezer (93 clips, deleted).

| reading | n | MAEST | baseline(s) | difference [95% CI] | pre-registered verdict |
|---|---|---|---|---|---|
| (a) family = RYM family | 25 | **0.28** [0.14, 0.48] | artist 0.48 [0.30, 0.67]; catalog 0.32 [0.17, 0.52] | vs artist −0.20 [−0.44, +0.04] | **fail** |
| (b) a RYM primary genre in MAEST's top 5 styles | 27 | **0.67** [0.48, 0.81] | none | top 10: also 0.67 | reported |
| (c) MAEST family ≠ artist family | 25 | truly breaks 0.69 (9/13); agrees with artist 0.67 (8/12) | CLAP 0.855 vs 0.806 | gap +2.6 points [−35, +40] | **fail** (needs ≥ 20) |

Mapping coverage: 27 of the 58 distinct RYM primary genres in the audit have a same-name Discogs style; 208 of 384 distinct style names map to a family on their own.

**What the per-album rows show.**
- The styles are often right at tag level. K-Pop albums get `K-pop` and `Pop Rap`, a heavy-metal album `Heavy Metal`, a blues-rock album `Blues Rock`, and a jazz-funk album `Jazz-Funk`, so (b) is 2 in 3.
- The family step loses this. RYM's lists include broad genres ("Pop"); MAEST's style names, as pre-registered, drop the Discogs parent genre. A K-pop album with `K-pop, Dance-pop, Synth-pop, House` therefore maps to electronic, and one with `K-pop, Contemporary R&B` maps to rnb-soul.
- One album came out as Comedy/Dialogue (a skit on the preview).
- **Exploratory, not pre-registered** (`--variant parent`, `lab/runs/a8-maest-rym-parent-2026-12-02.json`): adding each style's Discogs parent genre lifts (a) only to 0.32 (8/25), still below the artist family, and leaves (c) unchanged.

**Reading.** Zero-shot MAEST does not beat "use the artist's family", and it does not separate breaking albums (gap 2.6 points vs the 20 required), so it is not the break trigger §9 needs. Its tag-level hits (0.67) suggest it would be more useful as a *tag proposer*, scored at tag level, than as a family voter through `chooseWorld`. n = 25 is small: (a)'s interval reaches +0.04.

**Secondary (A7 rerun with MAEST on 1,515 albums).** Not started; this RYM part is reported first, as agreed.
