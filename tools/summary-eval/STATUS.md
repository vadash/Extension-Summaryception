# Summary evaluation — handoff

Scope: one private ST export, isolated Node ESM tool only. No live plugin changes. One writer at a time, sequential verified slices; read-only scouts may run together. Update this one file after each slice. Keep raw chat, answers, annotations and secrets out of Git, agent reports and terminal logs. User will test in SillyTavern separately.

## 1. Fixtures — verified

`tools/summary-eval/fixtures.js`: original ST JSONL, `mes` only. Skip header and ineligible records. First probe exposed 23 windows (counted messages, wrong); corrected to count assistant turns including greeting. Inline Node assertions passed for all 12 ranges in raw, clean and rendered modes. 183 records, 92 assistant turns, B01 0–14, B02 15–30 through B11 159–174, B12 175–182 (four turns). Raw 566,907 characters including labels, clean 273,000. Clean keeps bracket timestamps outside removed blocks; drops auxiliary blocks and strips tags. Day mentions in 63 vs 85 messages, so check temporal fidelity, not just size. Rendered means already-rendered input, not preset emulation. R:/downloads/ff_glm_572.json only applies to the later part, so don't use it on the whole chat. Use one uniform clean policy; compare raw separately. Private artifact directory `tools/summary-eval/local/` excluded from Git, lint and format.

External inputs: `C:/projects/_rp/_presets/SLOP/chat/ST_chat_raw.jsonl`, StoneText OpenAI JSONL config `C:/projects/_hobby/StoneText/.work/portable/StoneText-win-x64/.env` (never print or copy credentials). Future corpus goal 70% adult/romance, 30% other RP; one story cannot demonstrate generalization. No examples sourced from it.

## 2. Independent reference facts — verified

`local/slop.golden.json` (ignored): 6 private paraphrases each for B01/B04/B06/B09, weighted 3 critical, 2 important, 1 useful. Source indices, weights and IDs checked before generation. Each has a scene hour. Report weighted fact retention, critical recall, unsupported claims, format and refusal rates separately. Count failures as lost facts for usable recall, not for conditional draft recall. No tuning on later windows. No plugin rollout without review.

Plan: `docs/experiment_part_2.md`, reference `docs/experiments_part_1.md`. Tool-only commits use `--no-verify` per user; run focused checks manually. First commit b338049 passed hook including tests.

## 3. Transport — verified

`local/datasets.json` maps `slop` to external chat and env paths. `provider.js` loads only the selected model (first by default), sends SSE, records content, finish, timing, provider usage and reasoning counts, never raw reasoning or credentials. 19 Qwen4 35B A3B entries, 32k input, 8k output. Two arithmetic probes returned the correct answer: 0 vs 10 reasoning tokens off vs low. Synthetic length and interrupted stream cases detected. Next: prompt variants, private replay and scoring, live waves.

## 4. Wave 1 — captured

Root command prefix below: `node tools/summary-eval/cli.js`. `inspect --dataset slop` then `run --dataset slop --run screen --suite ablation --concurrency 6`. All 48 first attempts passed the harness gates (no retries, empty frozen prior, production default 280 target). 0 detected refusals. A0 baseline off 340 generated tokens vs A9 low 1,884; A10 low peaked at 122.5 s on one call. Usage billed by provider; stored token counts and size checks are production fallback estimates without ST. The target is not a hard ceiling. No conclusion about quality from format. `score --run screen` replays validation offline, `compare --runs screen,fields` reads original scores. Same run and inputs reuses each saved attempt, mismatched fingerprints stop; choose new run IDs for changes. Private `local/runs/<id>/` contains inputs and outputs; delete only deliberately.

`judge --run screen --concurrency 6` uses the same model with low thinking, blind to variant, source + frozen reference facts + candidate; `grades --run screen` reuses cached judgments offline. 2 full, 1 partial, 0 absent, -1 contradiction, capped at zero for credit. Judge failures excluded, not model failures. Judge signals are not human ground truth. Next: field ablation, equal-span budgets, recursion, reliability and synthesis.

## 5. Blinded screen and new references

Screen (B01/B04/B06/B09), n=4 per arm. Weighted recall gives half credit for partial. Critical requires full credit. Flagged = number of drafts with an unsupported assertion / count of contradicted references. Means for tokens and latency. Same-model judge scored all 48.

| ID | Strategy | Recall % | Critical % | Flagged | Stored est | Input | Output | Seconds |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| A0 | Production off | 69.6 | 33.3 | 0/0 | 347 | 7209 | 340 | 8.4 |
| A1 | Clean off | 67.0 | 41.7 | 0/1 | 399 | 6526 | 369 | 8.1 |
| A2 | Clean + independent example | 80.4 | 66.7 | 0/0 | 347 | 6630 | 336 | 5.4 |
| A3 | Clean + short style | 64.3 | 25.0 | 0/1 | 411 | 6308 | 395 | 12.0 |
| A4 | Ledger + prose | 61.6 | 25.0 | 0/1 | 254 | 6743 | 716 | 24.9 |
| A5 | Grounded JSON | 68.8 | 33.3 | 1/0 | 406 | 6712 | 674 | 23.3 |
| A6 | Grounded lines | 66.1 | 25.0 | 0/0 | 378 | 6710 | 539 | 14.7 |
| A7 | A2 repeated payload | 64.3 | 33.3 | 0/1 | 359 | 12478 | 345 | 11.0 |
| A8 | A5 repeated payload | 75.0 | 58.3 | 0/1 | 353 | 12624 | 557 | 11.1 |
| A9 | Production low | 71.4 | 41.7 | 0/0 | 335 | 7208 | 1884 | 34.0 |
| A10 | A2 low | 68.8 | 25.0 | 1/0 | 333 | 6629 | 2737 | 62.7 |
| A11 | A5 low | 60.7 | 16.7 | 0/1 | 274 | 6711 | 2121 | 42.5 |

Hour matched 3/4 except A6 2/4. A2 led at similar output cost to production. A5 did not reproduce the StoneText gain. Keep testing it to learn which fields matter. Time varies with shared router load. Screen is exploratory.

Independent private annotator added 46 facts on the other eight windows before full capture, with no access to candidates. Verified merged reference file: 70 facts, 12 windows. `run --dataset slop --run full --variant A0,A2,A5 --batches all --concurrency 2 --retries 1 --fallback A2` tests the baseline, screen winner and StoneText transfer. Fallback here means another prompt on the same pool, not a different model; A2→A2 is a further original-prompt attempt. `judge --run full`.

## 6. Wave 2 — evidence fields

`run --dataset slop --suite fields --run fields --concurrency 6` then `judge --run fields`. Same four development cases. Every rejected draft was out of size bounds. All judged. Stored budget matters: selecting on raw draft recall alone would pick a strategy that committed nothing.

| ID | Fields in order | Accepted | Draft recall % | Usable recall % | Output |
|---|---|---:|---:|---:|---:|
| G0 | s | 3/4 | 62.5 | 45.5 | 396 |
| G1 | k s | 0/4 | 88.4 | 0 | 628 |
| G2 | t s | 3/4 | 64.3 | 50.9 | 454 |
| G3 | c s | 3/4 | 80.4 | 58.0 | 452 |
| G4 | k c s | 3/4 | 78.6 | 58.0 | 608 |
| G5 | k t c s | 3/4 | 75.9 | 56.3 | 624 |
| G6 | k t s c | 1/4 | 81.3 | 17.0 | 717 |

Cue before sentence had better usable recall, not better raw recall. No strong causal finding: G5 repeats A5 yet differs even at temperature zero. The larger input/keyed variants do not consistently help. Re-run at matched realized lengths before interpreting format effects.

## 7. Wave 3–5 execution

Full first pass: A0 11/12, A2 12/12, A5 10/12. 40 attempts for 36 accepted outputs. Four size rejections; no detected refusals. A0 needed A2 fallback once, A5 recovered twice on repair. Full is an eventual-outcome comparison, not pure same-prompt per arm. Next: equal-span sizes `size{turns}-{target}`, `folds` from full and `livefolds` from rolling, robustness and repeated probes.

| Full chat | Final recall % | Critical % | Other 8 recall % | Other 8 critical % | Exact hour | Unsupported / contradictions | Generated per accepted incl. retries |
|---|---:|---:|---:|---:|---:|---:|---:|
| A0 | 67.0 | 38.9 | 68.3 | 41.7 | 9/11 | 2/2 | 428 |
| A2 | 69.6 | 44.4 | 70.9 | 54.2 | 8/11 | 1/1 | 321 |
| A5 | 73.1 | 52.8 | 76.5 | 66.7 | 8/11 | 0/0 | 695 |

`grades --run full --batches B02,B03,B05,B07,B08,B10,B11,B12` isolates windows not in development (still same story). A5 overtook A2 after repairs at 2.17× generated tokens per accepted Snippet. A5 obeyed field order on all 14 attempts but 15 individual cues missed the word limit; this is measured, not rejected. A5 repairs on B08 and B09, A0 B09 failed twice before falling back. A2 strongest reliability/cost so far.

## 8. Reproduction and diagnostics

Standalone prerequisites: modern Node (22+), repo dev dependencies, configured `tools/summary-eval/local/datasets.json` shaped as `{ "slop": { "chat": "external.jsonl", "env": "external-provider-file" } }`. Provider JSONL expects `type: openai`, `url`, `key`, `model`, `max_input_tokens`, `max_output_tokens`. `--model` selects another entry group. Never print the provider file. `inspect --chat path` needs no credentials. `run` and `judge` send private text, `grades`, `compare`, `score` and `inspect` are offline. `--prior path` takes a JSON map of batch ID to frozen prior text. `--rolling` instead accumulates accepted Snippets per arm, stopping on an exhausted window. Use `--mode rendered` for preprocessed exports or `--mode raw` for robustness. To add a dataset, supply a matching `<dataset>.golden.json` keyed by eight-turn B IDs; each entry has `sceneTime` (YYYY-MM-DD HH or null) and `facts` of `{id, claim, weight, source:[indices]}`. Run from repository root.

`node --test tools/summary-eval/edge.test.js`: 4/4 passed after replacing a brittle whitespace expectation with a content check. Covers hidden passages, opening greeting, clock preservation, an in-story refusal vs actual declines, three grounded formats and fabricated keys, incomplete SSE and truncation. ESLint passed. No live model or private fixture needed for these tests.
