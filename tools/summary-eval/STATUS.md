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
