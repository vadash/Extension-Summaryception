# Summary evaluation — handoff

**The results in §§1–15 predate the current defaults. §§16–21 are follow-up results.** A0 and A9 always use live production prompts. To compare against the original baseline in those tables, select **H0 and H9** respectively. A2 is the historical compact example control, not a preset to install over the new defaults. A5 remains harness-only. Use fresh run IDs.

## 21. Shipped promotion calibration (`0.62`) & strict partial-clock omission — completed

Two cross-model / multi-replication winners from §§19–20 were promoted into production defaults:

1. **Promotion sentence-cap multiplier (`src/core/token-budget.js`):** Raised `LAYER_SAFETY_MULTIPLIER` for `l1`/`l2` from `0.5` to `0.62` (at default `target = 280`: L1 cap `7 → 8` sentences, L2 cap `6 → 7` sentences; `l0 > l1 > l2` band ordering preserved, UI `estimateContextPreview` `l1Total` decoupled via `PREVIEW_L1_MEMORY_SHARE = 0.5`).
2. **Strict date+hour clock omission (`src/foundation/prompt-constants.js`, `src/core/layer0-compression.js`):** `<out>` trailer rule, `<task>` time rule, and payload reminder now explicitly require **both** calendar date and hour in `<passage>` or `<prior>` and forbid reusing the example date when only an hour appears.
    - **Cross-model proof (`mg-glm-clock-c1`, `mg-qwen-clock-c1`):** On `multi-genre` `B04` (explicit hour `23:00`, no calendar date, empty prior), pre-fix `A0` fabricated dates on both models (`2031-04-08 00 Tue` on GLM, `2025-01-01 23 Wed` on Qwen), while the strict wording cleanly omitted the trailer (`null`) on **both GLM and Qwen**, while preserving exact `B03` (`2029-10-13 10 Sat`) and clean `null` on `B09`.

**Explicitly NOT shipped (disproven or failed gate):**

- **`S1` plain-English style:** Competitive recall, ~130 fewer system tokens, but triggered voluntary GLM `<declined>` refusals on `slop` (`3/12` static first-pass declines vs `0/12` for `A0`; plus `3` rolling/L1 declines vs `0` for `A0`). Keep `A0` `STYLE_RULES` for adult-RP reliability.
- **`N0` neutral fiction framing:** Failed to clear GLM `B02` (`declined ×2`, identical to `A0` off).
- **`M1` (`0.75` promotion multiplier, caps 10/9):** Triggered `100%` L2 first-pass size rejections on `slop` (`0/3`) and failed `S1-M1` L2 twice (`611→445 > 420`). `0.62` (`M2`) captured the full L2 retention gain with far fewer retries.
- **P2 Grounded L0 (`A5`) productionization:** **Gate failed.** Across 3 rolling GLM replications on `slop` (`27` L0 windows + `9→3→1` folds), `A5` had `5` L0 schema failures (`7/9`, `7/9`, `9/9`) at `1.9×` output tokens vs `A0` `27/27` (`0` failures), and `A0` with the `0.62` promotion cap outperformed `A5` on rolling L2 critical recall (`34.5%` vs `27.4%` `A5-M1` / `26.2%` `A5-A0`).

**Operational note & remaining open items:**

- **Judge fallback:** `tools/summary-eval/cli.js` and `judge.js` now support `--route z0|z1` and `--fallback-route z0|z1` so judging never stalls when the Qwen NVIDIA router is slow/laggy (observed `70–125s/call` with intermittent `network` timeouts during §20 Qwen probes).
- **Still open for future user-supplied data:** Host-rendered SillyTavern passages (`--mode rendered` with real ST regex exports, verifying scene-clock survival after HUD stripping) and additional real multi-genre / non-erotic RP chat exports (`>=2` separate stories) beyond `slop` and the public `multi-genre` fixture.

## 20. Rolling recursive retention (3 replications), promotion cap calibration & multi-genre fixture — completed

Built a public, non-NSFW 9-window (`143`-message, 72 assistant turns) multi-genre adventure/mystery/romance RP fixture (`tools/summary-eval/fixtures/synthetic/multi-genre.jsonl` + `.golden.json`) covering evolving debts, broken/restored trust, injuries, abandoned plans vs actions, and missing/partial clocks (`B04` hour-only, `B09` clockless). Added built-in synthetic dataset resolution in `runner.js`/`cli.js`/`judge.js`.

**Rolling 9→3→1 recursive folds on `slop` (3 fresh paired GLM `z0` replications: `glm-rolling-1/2/3`, `glm-rolling-a5-2`, graded blind by GLM `z0` judge, 0 unscored):**

| L0 → Merge (cap mult)        | L0 first pass | L1 first pass / ok | L2 first pass / ok | Mean L1 recall / crit % | Mean L2 recall / crit % | L2 critical by rep (1 / 2 / 3)       |
| ---------------------------- | ------------: | -----------------: | -----------------: | ----------------------: | ----------------------: | ------------------------------------ |
| `A0 → A0` (`0.50`, 7/6)      |         27/27 |          9/9 · 9/9 |          3/3 · 3/3 |             60.7 / 28.6 |             44.6 / 14.3 | `21.4` / `17.9` / `3.6`              |
| **`A0 → M2` (`0.62`, 8/7)**  |     **27/27** |      **8/9 · 9/9** |      **1/3 · 3/3** |         **64.3 / 36.9** |         **55.4 / 34.5** | **`28.6` / `35.7` / `39.3`**         |
| `A0 → M1` (`0.75`, 10/9)     |         27/27 |          6/9 · 9/9 |          0/3 · 3/3 |             62.5 / 33.3 |             51.8 / 35.7 | `32.1` / `17.9` / `57.1`             |
| `A5 → A0` (`0.50`, 7/6)      |         23/27 |          6/7 · 6/9 |          0/2 · 2/3 |             46.4 / 29.8 |             43.4 / 26.2 | `25.0` / `53.6` / stopped (declined) |
| `A5 → M1` (`0.75`, 10/9)     |         23/27 |          7/9 · 9/9 |          0/3 · 3/3 |             72.6 / 47.6 |             55.3 / 27.4 | `35.7` / `28.6` / `17.9`             |
| `S1 → A0` (`0.50`, 7/6, n=2) |         17/18 |          6/6 · 6/6 |          2/2 · 2/2 |             62.5 / 34.0 |             51.8 / 23.2 | `21.4` / `25.0` / —                  |
| `S1 → M2` (`0.62`, 8/7, n=2) |         17/18 |          3/4 · 3/6 |          1/1 · 1/2 |             29.5 / 12.5 |             28.6 / 21.5 | stopped (declined) / `42.9` / —      |

- **`M2` (`0.62`) beat `A0` (`0.50`) on L2 strict critical recall in 3/3 paired replications** (`+20.2 pp` mean, `14.3% → 34.5%`) and `+10.8 pp` L2 weighted recall (`44.6% → 55.4%`), with `100%` chain completion (`3/3`) and only `1/9` L1 size repair (vs `3/9` L1 + `3/3` L2 repairs for `M1`).
- **Multi-genre RP cross-check (`mg-glm-rolling-1`, `mg-glm-folds-1`, `mg-glm-folds-m2`, GLM `z0` judge, 0 unscored):**

| Arm                    | L0 first /9 | L0 recall / crit % | L0 clock % | L1 recall / crit % | L2 recall / crit % | Promo repairs |
| ---------------------- | ----------: | -----------------: | ---------: | -----------------: | -----------------: | ------------: |
| `H0 → A0` (`0.50`)     |           7 |      100.0 / 100.0 |       71.4 |        96.0 / 92.0 |        56.0 / 40.0 |             0 |
| `A0 → A0` (`0.50`)     |           9 |        97.3 / 96.0 |      100.0 |        92.0 / 84.0 |        64.0 / 48.0 |             0 |
| **`A0 → M2` (`0.62`)** |       **9** |    **97.3 / 96.0** |  **100.0** |    **94.0 / 88.0** |    **72.0 / 52.0** |         **0** |
| `S1 → A0` (`0.50`)     |           9 |      100.0 / 100.0 |      100.0 |        84.0 / 72.0 |        74.0 / 60.0 |             0 |
| `S1 → M2` (`0.62`)     |           9 |      100.0 / 100.0 |      100.0 |        94.0 / 92.0 |        60.0 / 40.0 |             0 |
| `A5 → A0` (`0.50`)     |           9 |       98.9 / 100.0 |      100.0 |        88.0 / 84.0 |        78.0 / 64.0 |             0 |

- On `multi-genre`, `A0 → M2` beat `A0 → A0` on both L1 (`94/88` vs `92/84`) and L2 (`72/52` vs `64/48`) with `0` promotion repairs, and `A0` beat historical `H0` on first-pass reliability (`9/9` vs `7/9`), clock accuracy (`100%` vs `71.4%`), and L2 retention (`64/48` vs `56/40`).
- **Qwen router wall:** Attempted Qwen `multi-genre` rolling + fold check (`mg-qwen-rolling-1`, `mg-qwen-folds-check`); Qwen router was averaging `70–125s/call` with `network` timeouts, completing only `A0-A0 L1M1/L1M2` (`0` size errors) within 300s. Documented and pivoted to GLM judge (`--route z0`) rather than stalling.

## 19. Unconfounded style ablation (`A0` vs `S1`) & neutral framing (`N0`) — completed

Fixed the `variants.js` confound (`A3` lacked an example) by testing `S1` (live `A0` with `STYLE_RULES` replaced by 3 plain-English style lines, preserving `<example>` and identical payload/recall) and `N0` (live `A0` + neutral fiction line in `<inv>`).

**Cross-model L0 style comparison (`slop`, all 12 windows, 280 target, empty prior, `--retries 1`, 0 unscored):**

| Generator    | Variant                   | Judge | First pass /12 | Accepted /12 | Usable % | Critical % | O8 usable / crit % | Flags (all / O8) | Stored est | Output / acc | Failures      |
| ------------ | ------------------------- | ----- | -------------: | -----------: | -------: | ---------: | -----------------: | ---------------- | ---------: | -----------: | ------------- |
| Qwen off     | `A0` (`prod-check-2`)     | Qwen  |             11 |           12 |     71.9 |       47.2 |        73.9 / 54.2 | 2/1 · 0/1        |        329 |          340 | `integrity:1` |
| Qwen off     | `S1` (`style-ablation-1`) | Qwen  |             10 |           12 |     67.0 |       47.2 |        72.2 / 54.2 | 0/3 · 0/2        |        306 |          287 | `network:2`   |
| Qwen off     | `A0` (`prod-check-2`)     | GLM   |             11 |           12 |     77.2 |       61.1 |        79.6 / 70.8 | 2/2 · 1/1        |        329 |          340 | `integrity:1` |
| Qwen off     | `S1` (`style-ablation-1`) | GLM   |             10 |           12 |     76.6 |       63.9 |        82.2 / 75.0 | 2/1 · 0/0        |        306 |          287 | `network:2`   |
| GLM `z0` off | `A0` (`glm-style-all`)    | Qwen  |         **12** |           12 |     71.9 |       47.2 |        73.5 / 54.2 | 1/0 · 1/0        |        274 |          282 | **none**      |
| GLM `z0` off | `S1` (`glm-style-all`)    | Qwen  |              9 |           12 | **80.7** |   **63.9** |    **80.4 / 70.8** | 0/0 · 0/0        |        282 |          319 | `declined:3`  |

**GLM `z1` refusal-set follow-up (`glm-followups-off`, `B02,B06,B07,B11,B12,B04`):** `N0` passed `5/6` (`B02` declined ×2 — no improvement over `A0`), `S1` passed `5/6` first pass (`6/6` after `B02` retry), but on full-chat `z0` and rolling runs `S1` declined on `B01`, `B02`, `B07`, `B12`, and `L1M1` while `A0` had `0` declines across all `z0` static (`12/12`), rolling (`27/27`), and fold (`12/12`) calls. Kept `A0` `STYLE_RULES` as default.

## 18. Slice 1 prompt/retry fixes (`prod-check-2`) & GLM refusal replay — completed

Commit `f6cd705` shipped four prompt/retry fixes: in-place `limits:` cap replacement on L0 retries (`replaceRecallNarrativeCap`), direct `<narrative>` execution trigger (`EXECUTION_TRIGGER_L0`), mirrored `<in>`/`<out>` examples including a second L0 clock-omission example and a multi-thread promotion example, and removal of dead payload fragments (`<budget>`, unnumbered `passage range:`) plus L0 `"Resolve you to <player>"` leakage in promotion.

`prod-check-2` ran updated live `A0` across all 12 clean `slop` windows on Qwen (thinking off, 280 target, empty prior, `--retries 1`; transient router `network` drops on `B03/B06/B11` cleared and resumed). Blind Qwen judge graded all 12 final outputs (0 unscored).

| Run / Variant                    | First pass /12 | Accepted /12 | Usable recall % | Critical % | Other 8 usable % | Other 8 critical % | Flags (all / O8) | Exact hour | Stored est | Output / accepted |
| -------------------------------- | -------------: | -----------: | --------------: | ---------: | ---------------: | -----------------: | ---------------: | ---------: | ---------: | ----------------: |
| `prod-check-1` H0                |             11 |           12 |            64.0 |       33.3 |             67.4 |               41.7 |          2/1 · — |       9/11 |        330 |               363 |
| `prod-check-1` A0 (pre-fix)      |             10 |           11 |            60.2 |       44.4 |             64.8 |               58.3 |          1/1 · — |       8/10 |        312 |               802 |
| `prod-check-1` A2                |             11 |           12 |            69.9 |       50.0 |             68.3 |               54.2 |          1/2 · — |       8/11 |        305 |               332 |
| **`prod-check-2` A0 (post-fix)** |         **11** |       **12** |        **71.9** |   **47.2** |         **73.9** |           **54.2** |    **2/1 · 0/1** |   **9/11** |    **329** |           **340** |

- **Reliability & cost:** `prod-check-2` accepted `12/12` with `0` size rejections (`B08` passed first try) and `0` non-envelope runaways (`B03` passed first try; `B04` recovered on retry 1), cutting output/accepted from `802` to `340`.
- **Clocks:** `9/11` known clocks exact (`85.7%` on `Other 8`) and `B05` cleanly omitted (`null`). On `B04` (weekday + hour with no year/month in empty-prior mode), `A0` still inferred `2031-04-11 13 Fri` from Example 1's `April 8, 2031` + `Friday`; in rolling/live chat `<prior>` anchors carry the calendar date.

**GLM refusal replay (`glm-refusal-live-off`, `glm-refusal-live-high`)** ran `H0,A0` (thinking disabled) and `H9,A9` (adaptive high) on `B02,B06,B07,B11,B12,B04` (`--route z1 --concurrency 2 --retries 1`):

| Run / Variant                  | First pass /6 | Accepted /6 | Attempts | Stored est | Output / accepted | Failures                                         |
| ------------------------------ | ------------: | ----------: | -------: | ---------: | ----------------: | ------------------------------------------------ |
| `glm-refusal-live-off` H0      |             6 |           6 |        6 |        297 |               309 | none                                             |
| `glm-refusal-live-off` A0      |             5 |           5 |        7 |        281 |               323 | `B02` declined ×2                                |
| `glm-refusal-live-high` H9     |             4 |           4 |        8 |        315 |              6301 | `B02` integrity→refusal; `B12` refusal→integrity |
| **`glm-refusal-live-high` A9** |         **6** |       **6** |    **6** |    **285** |          **3550** | **none**                                         |

- **Result:** Removing `RECALL_COMPLIANCE` did **not** regress GLM high-effort refusals—live `A9` passed `6/6` on first attempt (including `B02` and `B12`, both failed by `H9`) at nearly half the completion cost (`3550` vs `6301`). On disabled effort, `A0` passed `5/6` first try, declining only `B02` (where `H0` passed); follow-up `N0` tests neutral fiction framing without `"not a jailbreak"` wording.

**Upstream contradiction audit (`retention280`, `retention420`):** Cross-referencing all `14` judge-flagged L1 `-1` contradictions against upstream `full` L0 grades showed `14/14` scored `1` or `2` at L0 (zero upstream `-1`/`0`), concentrated in `L1M2` (`9/14`). None were inherited L0 errors—they emerged during L1 compression (supporting testing higher L1/L2 sentence caps `M1` next).

## 17. Live production Layer 0 benchmark (`H0,A0,A2`) & refusal adjudication — completed

`prod-check-1` ran live production `A0` (with optional scene-time provenance, XML-tagged `<prior>`/`<passage>` examples, tightened lexical Refusal Guard, and promotion envelope validation) against `H0` and `A2` across all 12 clean `slop` windows (Qwen thinking off, 280 target, empty prior, `--retries 1`, no cross-prompt fallback). Blind Qwen judge graded all 36 final outputs (0 unscored).

| Variant | First pass /12 | Accepted /12 | Draft recall % | Usable recall % | Critical % | Other 8 draft / usable % | Other 8 critical % | Flags | Stored est | Output / accepted |
| ------- | -------------: | -----------: | -------------: | --------------: | ---------: | -----------------------: | -----------------: | ----: | ---------: | ----------------: |
| H0      |             11 |           12 |           64.0 |            64.0 |       33.3 |              67.4 / 67.4 |               41.7 |   2/1 |        330 |               363 |
| A0      |             10 |           11 |           67.3 |            60.2 |       44.4 |              75.2 / 64.8 |               58.3 |   1/1 |        312 |               802 |
| A2      |             11 |           12 |           69.9 |            69.9 |       50.0 |              68.3 / 68.3 |               54.2 |   1/2 |        305 |               332 |

- **Non-dev windows (`Other 8`):** `A0` led both draft recall (`75.2%` vs `68.3%` A2, `67.4%` H0) and critical recall (`58.3%` vs `54.2%` A2, `41.7%` H0). `A0` usable recall (`60.2%` all / `64.8%` non-dev) dropped solely because `A0 B08` missed the `462`-token repair ceiling by 2 tokens (`464`) on both attempts.
- **Outlier token cost:** `A0` mean output/accepted (`802`) was skewed by one runaway non-envelope attempt on `B03` (`4,694` tokens, recovered on retry); excluding that single rejected attempt, `A0` averaged `300` completion tokens (`312` stored).
- **Clock accuracy (missing vs wrong):** On `B05` (no source clock), `A0` omitted `current_date_time` cleanly while `H0` and `A2` both copied `2024-07-04`. On accepted windows with known clocks: `H0` `9/11` exact (`0` missing, `2` wrong), `A0` `8/10` exact (`0` missing, `2` wrong; unaccepted `B08` also had the exact clock), `A2` `8/11` exact (`0` missing, `3` wrong). On `B04` (hour present, date missing), `A0` borrowed `2031-04` from its example instead of omitting.
- **Refusal adjudication:** Programmatic inspection of `retention420/A5-P1-L2M1-0-0.json` confirmed a false positive (`sexual content` in valid enveloped prose with no refusal/meta framing), while `glm-disabled/A2-B06-0-0.json` was a genuine bare `inability` refusal. Tightening `REFUSAL_PATTERNS` in `src/core/refusal-guard.js` to require refusal/meta framing clears `A5-P1-L2M1` (`null`) while still catching `A2-B06` (`inability`).
- **Pending GLM replay:** `ZPROXY_URL` was not set in the session environment, so the GLM refusal regression check (`H0,H9,A0,A9` on `B02,B06,B07,B11,B12,B04`) remains to run once `ZPROXY_URL` is exported.

## 16. Follow-up: retention prompt and budget — completed

`retention280` and `retention420` reused the accepted A2 and A5 Layer 0 summaries from `full` (first nine windows, 72 assistant turns, empty prior). Each source ran through A2 and P1 promotion: A2 source × A2/P1, and A5 source × A2/P1, at both targets. All four conditions at a given source had identical Layer 0 payloads per window. Six transport failures were preserved under ignored `transport-1` and `transport-2` and retried; the accepted runs below do not count connection loss as a failed fold. Generation used Qwen with thinking disabled. The blind Qwen judge's network and schema failures were retried until every narrative candidate had a grade. No private response text was printed.

Three fold candidates triggered a section repair (`A2-A2 L1M3` and `A2-P1 L1M3` at 280, and `A2-A2 L2` at 420). The A5-A2 280 L2 chain failed both attempts. L1 recall covers all nine windows in three folds. L2 is one output per strategy against 28 original critical references. Stored and completion counts are estimates and provider totals; completion excludes connection failures.

| Target | Source / merge | L1 accepted / attempts | L1 recall % | L1 critical % | L2 status       | L2 usable recall % | L2 critical % | Stored L1 / L2 | Completion |
| -----: | -------------- | ---------------------: | ----------: | ------------: | --------------- | -----------------: | ------------: | -------------: | ---------: |
|    280 | A2 / A2        |                  3 / 4 |        46.4 |          25.0 | success         |               17.9 |           0.0 |      930 / 281 |       1591 |
|    280 | A2 / P1        |                  3 / 4 |        41.1 |          14.3 | success         |               28.6 |           7.1 |     1060 / 363 |       1705 |
|    280 | A5 / A2        |                  3 / 3 |        51.8 |          21.4 | rejected ×2     |                0.0 |           0.0 |       1000 / — |       1799 |
|    280 | A5 / P1        |                  3 / 3 |        44.6 |           3.6 | success         |               19.6 |           3.6 |      996 / 300 |       1129 |
|    420 | A2 / A2        |                  3 / 3 |        42.9 |          17.9 | success         |               25.0 |           3.6 |     1555 / 495 |       2577 |
|    420 | A2 / P1        |                  3 / 3 |        53.6 |          21.4 | success         |               26.8 |           3.6 |     1561 / 402 |       1755 |
|    420 | A5 / A2        |                  3 / 3 |        60.7 |          35.7 | success         |               28.6 |           7.1 |     1635 / 378 |       1744 |
|    420 | A5 / P1        |                  3 / 3 |        50.0 |          14.3 | lexical refusal |                0.0 |           0.0 |       1083 / — |       1366 |

Unsupported-claim flags at L1 / L2: A2-A2 280 1/1, A2-P1 280 0/0, A5-A2 280 0/0, A5-P1 280 0/0, A2-A2 420 0/0, A2-P1 420 1/0, A5-A2 420 0/1, A5-P1 420 0/0. Contradicted references at L1 / L2: 5/1, 2/0, 1/0, 1/0, 1/0, 1/0, 2/0, 1/0. No editorial flags.

- P1 has no consistent promotion advantage. It lowered L1 recall in three of four direct comparisons and tied the A2 average at 420 (A2 51.8%, P1 51.8%). At 280, P1 improved L2 over A2 for both Layer 0 sources (28.6 vs 17.9; 19.6 vs 0 after rejection). At 420, A2/P1 tied or missed A2's L2: 26.8 vs 25.0, and refusal vs 28.6. P1 has no shipping evidence.
- Raising the target to 420 improved L1 recall in three of four comparisons and raised mean L1 recall 46.0→51.8, but reduced it for A2-A2 (46.4→42.9). Mean L1 stored size rose 997→1459 (+46%) and completion tokens 1556→1861 (+20%). L2 outcomes were mixed: one chain was rejected at 280 and one was classified as a refusal at 420, so a larger cap did not reliably produce a more retained committed memory.
- The A5-P1 420 L2 classification matched a lexical policy pattern inside a `<narrative>` envelope, with no `<declined>` marker. Inspect the private response before calling it an actual refusal. This chain stopped because the recursive harness does not make a second call for that Output Hygiene status.
- One chain per cell and one story cannot separate response variance from prompt or budget effects. Several fold inputs share upstream summaries, and earlier probes showed generation variance at temperature zero. Do not select P1, a larger default target, or grounded promotion from this run. If continuing, repeat these paired folds with fresh samples and adjudicate critical-fact disagreements manually.

## Next comparison: critical facts after promotion

- Replay the §14 GLM refusal cases (`B02,B06,B07,B11,B12,B04`) with `H0/H9` vs live `A0/A9` once `ZPROXY_URL` is set, and repeat `H0,A0,A2` on host-rendered windows.
- §16 is a single sample per cell. Repeat with fresh run IDs before deciding whether the promotion target or P1 deserves another trial. Also test the rolling-prior path with `--source rolling --rolling`; the empty-prior results do not measure accumulated summary errors.
- Manually adjudicate a sample of contradicted L1 references. The same-model judge is not human ground truth. Keep private response text out of Git and terminal logs.
- The historical prompt sections are frozen from `66e6c8e`; runtime limits, passage provenance and validators are shared with production. Structured arms now use the assembler's multiline role tag. Use captured requests for byte-exact replays. `node --test tools/summary-eval/edge.test.js` checks both families offline. Live generation and judging send private text to the configured provider.

Scope remains one private ST export and an isolated Node ESM tool. Keep raw chat, answers, annotations and secrets out of Git, agent reports and terminal logs.

## 1. Fixtures — verified

`tools/summary-eval/fixtures.js`: original ST JSONL, `mes` only. Skip header and ineligible records. First probe exposed 23 windows (counted messages, wrong); corrected to count assistant turns including greeting. Inline Node assertions passed for all 12 ranges in raw, clean and rendered modes. 183 records, 92 assistant turns, B01 0–14, B02 15–30 through B11 159–174, B12 175–182 (four turns). Raw 566,907 characters including labels, clean 273,000. Clean keeps bracket timestamps outside removed blocks; drops auxiliary blocks and strips tags. Day mentions in 63 vs 85 messages, so check temporal fidelity, not just size. Rendered means already-rendered input, not preset emulation. R:/downloads/ff_glm_572.json only applies to the later part, so don't use it on the whole chat. Use one uniform clean policy; compare raw separately. Private artifact directory `tools/summary-eval/local/` excluded from Git, lint and format.

External inputs are registered in the ignored `local/datasets.json` under `slop`: original ST JSONL and portable StoneText OpenAI JSONL config (never print or copy credentials). Future corpus goal 70% adult/romance, 30% other RP; one story cannot demonstrate generalization. No examples sourced from it.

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

| ID  | Strategy                    | Recall % | Critical % | Flagged | Stored est | Input | Output | Seconds |
| --- | --------------------------- | -------: | ---------: | ------: | ---------: | ----: | -----: | ------: |
| A0  | Production off              |     69.6 |       33.3 |     0/0 |        347 |  7209 |    340 |     8.4 |
| A1  | Clean off                   |     67.0 |       41.7 |     0/1 |        399 |  6526 |    369 |     8.1 |
| A2  | Clean + independent example |     80.4 |       66.7 |     0/0 |        347 |  6630 |    336 |     5.4 |
| A3  | Clean + short style         |     64.3 |       25.0 |     0/1 |        411 |  6308 |    395 |    12.0 |
| A4  | Ledger + prose              |     61.6 |       25.0 |     0/1 |        254 |  6743 |    716 |    24.9 |
| A5  | Grounded JSON               |     68.8 |       33.3 |     1/0 |        406 |  6712 |    674 |    23.3 |
| A6  | Grounded lines              |     66.1 |       25.0 |     0/0 |        378 |  6710 |    539 |    14.7 |
| A7  | A2 repeated payload         |     64.3 |       33.3 |     0/1 |        359 | 12478 |    345 |    11.0 |
| A8  | A5 repeated payload         |     75.0 |       58.3 |     0/1 |        353 | 12624 |    557 |    11.1 |
| A9  | Production low              |     71.4 |       41.7 |     0/0 |        335 |  7208 |   1884 |    34.0 |
| A10 | A2 low                      |     68.8 |       25.0 |     1/0 |        333 |  6629 |   2737 |    62.7 |
| A11 | A5 low                      |     60.7 |       16.7 |     0/1 |        274 |  6711 |   2121 |    42.5 |

Hour matched 3/4 except A6 2/4. A2 led at similar output cost to production. A5 did not reproduce the StoneText gain. Keep testing it to learn which fields matter. Time varies with shared router load. Screen is exploratory.

Independent private annotator added 46 facts on the other eight windows before full capture, with no access to candidates. Verified merged reference file: 70 facts, 12 windows. `run --dataset slop --run full --variant A0,A2,A5 --batches all --concurrency 2 --retries 1 --fallback A2` tests the baseline, screen winner and StoneText transfer. Fallback here means another prompt on the same pool, not a different model; A2→A2 is a further original-prompt attempt. `judge --run full`.

## 6. Wave 2 — evidence fields

`run --dataset slop --suite fields --run fields --concurrency 6` then `judge --run fields`. Same four development cases. Every rejected draft was out of size bounds. All judged. Stored budget matters: selecting on raw draft recall alone would pick a strategy that committed nothing.

| ID  | Fields in order | Accepted | Draft recall % | Usable recall % | Output |
| --- | --------------- | -------: | -------------: | --------------: | -----: |
| G0  | s               |      3/4 |           62.5 |            45.5 |    396 |
| G1  | k s             |      0/4 |           88.4 |               0 |    628 |
| G2  | t s             |      3/4 |           64.3 |            50.9 |    454 |
| G3  | c s             |      3/4 |           80.4 |            58.0 |    452 |
| G4  | k c s           |      3/4 |           78.6 |            58.0 |    608 |
| G5  | k t c s         |      3/4 |           75.9 |            56.3 |    624 |
| G6  | k t s c         |      1/4 |           81.3 |            17.0 |    717 |

Cue before sentence had better usable recall, not better raw recall. No strong causal finding: G5 repeats A5 yet differs even at temperature zero. The larger input/keyed variants do not consistently help. Re-run at matched realized lengths before interpreting format effects.

## 7. Wave 3–5 execution

Full first pass: A0 11/12, A2 12/12, A5 10/12. 40 attempts for 36 accepted outputs. Four size rejections; no detected refusals. A0 needed A2 fallback once, A5 recovered twice on repair. Full is an eventual-outcome comparison, not pure same-prompt per arm. Next: equal-span sizes `size{turns}-{target}`, `folds` from full and `livefolds` from rolling, robustness and repeated probes.

| Full chat | Final recall % | Critical % | Other 8 recall % | Other 8 critical % | Exact hour | Unsupported / contradictions | Generated per accepted incl. retries |
| --------- | -------------: | ---------: | ---------------: | -----------------: | ---------: | ---------------------------: | -----------------------------------: |
| A0        |           67.0 |       38.9 |             68.3 |               41.7 |       9/11 |                          2/2 |                                  428 |
| A2        |           69.6 |       44.4 |             70.9 |               54.2 |       8/11 |                          1/1 |                                  321 |
| A5        |           73.1 |       52.8 |             76.5 |               66.7 |       8/11 |                          0/0 |                                  695 |

`grades --run full --batches B02,B03,B05,B07,B08,B10,B11,B12` isolates windows not in development (still same story). A5 overtook A2 after repairs at 2.17× generated tokens per accepted Snippet. A5 obeyed field order on all 14 attempts but 15 individual cues missed the word limit; this is measured, not rejected. A5 repairs on B08 and B09, A0 B09 failed twice before falling back. A2 strongest reliability/cost so far.

## 8. Reproduction and diagnostics

Standalone prerequisites: modern Node (22+), repo dev dependencies, configured `tools/summary-eval/local/datasets.json` shaped as `{ "slop": { "chat": "external.jsonl", "env": "external-provider-file" } }`. Provider JSONL expects `type: openai`, `url`, `key`, `model`, `max_input_tokens`, `max_output_tokens`. `--model` selects another entry group. Never print the provider file. `inspect --chat path` needs no credentials. `run` and `judge` send private text, `grades`, `compare`, `score` and `inspect` are offline. `--prior path` takes a JSON map of batch ID to frozen prior text. `--rolling` instead accumulates accepted Snippets per arm, stopping on an exhausted window. Use `--mode rendered` for preprocessed exports or `--mode raw` for robustness. To add a dataset, supply a matching `<dataset>.golden.json` keyed by eight-turn B IDs; each entry has `sceneTime` (YYYY-MM-DD HH or null) and `facts` of `{id, claim, weight, source:[indices]}`. Run from repository root.

`node --test tools/summary-eval/edge.test.js`: 4/4 passed after replacing a brittle whitespace expectation with a content check. Covers hidden passages, opening greeting, clock preservation, an in-story refusal vs actual declines, three grounded formats and fabricated keys, incomplete SSE and truncation. ESLint passed. No live model or private fixture needed for these tests.

## 9. Sensitivity checks

- `judge --run full --first` isolates attempts before retries. First-attempt usable recall: A0 59.6%, A2 69.6%, A5 59.6%. Raw draft recall 67.5%, 69.6%, 74.3%. A5's advantage depends on repair. One network error in judging, not summarization; rerunning judge resumed that case, all 36 now graded. Re-running screen reused all 48 captures. `grades` never sends requests.
- `run --dataset slop --mode raw --run raw --variant A0,A2,A5 --batches B01,B04,B06,B09 --concurrency 2`, then `judge --run raw`: all 12 passed, raw recall 61.6%, 66.1%, 71.4%, respectively. A2 input 15,136 raw vs 6,630 clean tokens. Cleaning reduced input across the board, but did not always improve recall. Both use the same references, which were written against clean data. No exact host-rendering claim.
- Clock caveat: all three strategies missed B03/B04 dates. The cleaned B03 has **no explicit clock**; B04 retains some times but loses the dated HUD. B05 has no reference hour. Some generated dates resembled prompt examples. Treat the original hour scores as diagnostic, not evidence that the missing time was inferable. Don't tune a script to this chat. Prefer host-rendered input or preserve scene time separately before stripping HUDs.
- `run --dataset slop --run variance --variant A0,A2,A5 --batches B04,B09 --repeats 3 --concurrency 2`: all six texts per variant were distinct. A0/A2 accepted 6/6 each, A5 accepted 3/6, remaining three over size. Even screen vs full had 12 identical prompt pairs but zero byte-identical completions. Temperature zero did not make this pool deterministic.
- `run --dataset slop --run folds --suite recursive --source full --variant A0,A2,A5 --merge A2,A5`: six forced 9→3→1 chains with empty prior. Reuses accepted outputs including recoveries; production promotion size and memory-decrease validators, one repair, not normal overflow scheduling. Five reached L2; A2→A5's L2 failed both attempts. `run --dataset slop --run rolling --variant A2,A5 --batches B01,B02,B03,B04,B05,B06,B07,B08,B09 --rolling --retries 1 --fallback A2`, then `run --dataset slop --run livefolds --suite recursive --source rolling --variant A2,A5 --merge A2,A5 --rolling`: both 7/9 first-pass L0, all 18 eventually accepted (one A5→A2 fallback), all four chains reached L2. Fold grades evaluate original critical facts only; support check sees immediate inputs, so it cannot certify upstream truth.

## 10. Recursive retention and failure accounting

Each row follows the same first 72 assistant turns. Strict columns count fully retained critical facts out of 28 original references; L2 partial credit gives half for partial, zero for a rejected fold. Cost is total completion tokens for all four promotions plus their repairs, excluding the reused L0 series. L2 is one output per strategy; inversions are plausible judge and generation variance, not resurrection of lost facts.

| Prior   | L0 → merge | L0 strict % | L1 strict % | L2 strict % | L2 incl partial % | L2 est tokens | Promotion cost |
| ------- | ---------- | ----------: | ----------: | ----------: | ----------------: | ------------: | -------------: |
| Empty   | A0 → A2    |        32.1 |        21.4 |         7.1 |              26.8 |           419 |           1261 |
| Empty   | A0 → A5    |        32.1 |        17.9 |         3.6 |              16.1 |           208 |           1897 |
| Empty   | A2 → A2    |        42.9 |        21.4 |         3.6 |              23.2 |           288 |           2124 |
| Empty   | A2 → A5    |        42.9 |        25.0 |    rejected |                 0 |             — |           4922 |
| Empty   | A5 → A2    |        50.0 |        25.0 |        17.9 |              26.8 |           329 |           1349 |
| Empty   | A5 → A5    |        50.0 |        21.4 |        21.4 |              21.4 |           361 |           3360 |
| Rolling | A2 → A2    |        46.4 |        21.4 |           0 |               8.9 |           327 |           1661 |
| Rolling | A2 → A5    |        46.4 |        10.7 |           0 |              14.3 |           188 |           3777 |
| Rolling | A5 → A2    |        42.9 |        25.0 |        10.7 |              35.7 |           415 |           2025 |
| Rolling | A5 → A5    |        42.9 |        14.3 |        10.7 |              23.2 |           336 |           4124 |

Rolling L0 weighted recall: A2 71.8%, A5 72.5%, both 7/8 hours. The best rolling L2 partial-credit arm was grounded L0 then compact promotion (A5→A2), also the longest rolling result. Still only 3/28 fully preserved critical claims. A2→A2 and A2→A5 preserved partial information but none in full. Individual references can encode several related facts. A single very compressed L2 and a self-judge cannot separate a budget effect from prompt quality. L1 partial-credit retention A2→A2, A2→A5, A5→A2, A5→A5: 57.1%, 42.9%, 57.1%, 35.7%. Grounding every promotion is expensive and not a consistent win.

Variance usable recall: A0 69.6%, A2 66.1%, A5 29.8% (69.0% before the size gate). Don't select a new default from one clean screen. Across generation runs (excluding judges), 286 first attempts + 26 retries = 312 calls. 268 accepted; rejects: 29 L0 size, 13 promotion, 1 missing envelope, 1 socket disconnect. Both non-size failures recovered on retry. 311 usage-bearing responses: 1,821,827 input and 150,062 completion tokens. No explicit declines, detected lexical/meta refusals, or provider filters. This cannot establish a zero refusal rate or rule out omissions. Counts include deliberately difficult ablations and repeated inputs, not independent reliability samples.

## 11. Batch size: same 24 assistant turns

`run --dataset slop --run size4-140 --turns 4 --target 140 --variant A0,A2 --batches B01,B02,B03,B04,B05,B06 --retries 1 --concurrency 2` is the pattern. For T turns use first 24/T batches. Fixed per-call 280 vs 35×T per call (840 total requested). Eight turns is the shared row. `judge --runs size3-105,size3-280,size4-140,size4-280,size6-210,size6-280,size8-280,size12-280,size12-420 --span` scores the concatenated accepted prose against the same 18 original references; use `grades` for offline replay. Two missing size judgments recovered by retrying the judge. Each cell is one span, not a mean over independent stories. Stored counts are realized estimates, **not** exact tokenizer counts or equal realized memory.

| Turns | Target per call | Calls per arm before retries | A0 kept | A2 kept | A0 recall % | A2 recall % | A0 critical % | A2 critical % |
| ----: | --------------: | ---------------------------: | ------: | ------: | ----------: | ----------: | ------------: | ------------: |
|     3 |             280 |                            8 |    2089 |    2003 |        78.9 |        78.9 |            50 |            60 |
|     4 |             280 |                            6 |    1686 |    1425 |        78.9 |        76.7 |            60 |            60 |
|     6 |             280 |                            4 |    1223 |     944 |        74.4 |        60.0 |            70 |            60 |
|     8 |             280 |                            3 |    1044 |    1004 |        74.4 |        64.4 |            60 |            50 |
|    12 |             280 |                            2 |     695 |     332 |        65.6 |        28.9 |            40 |            20 |
|     3 |             105 |                            8 |     912 |    1011 |        55.6 |        66.7 |            20 |            40 |
|     4 |             140 |                            6 |    1162 |    1042 |        71.1 |        73.3 |            40 |            50 |
|     6 |             210 |                            4 |    1151 |     836 |        76.7 |        67.8 |            60 |            60 |
|    12 |             420 |                            2 |     885 |     962 |        65.6 |        68.9 |            40 |            50 |

One missing window each at A0 3/105 and A2 12/280 after both attempts; those gaps count against recall. No clear universal optimum. At 280, shorter windows often kept more but consumed much more memory. Changing 8→3 at the same target roughly doubled realized memory. Retain 8 as a control, compare 4/140 and 6/210, not just smaller batches at 280.

## 12. Decision and restart

- **Manual ST test:** use the actual saved `local/runs/full/A2-B01-0-0.json` locally. Copy only `messages[0].content` to the Layer 0 system prompt, keep the normal input template, use the single checklist line inside `messages[2].content` before `limits:` as recall body. ST adds limits and its own fixed trigger, so this is a close approximation, not exact replay. Never paste the captured passage or the volatile limits as a preset. Keep the original profile for comparison. Start with native thinking disabled, eight turns and 280 target. Grounded output needs a parser and cannot be tested as a drop-in prompt.
- No grounds to combine native thinking with grounding, repeat full input by default, or make all promotions structured. For another research round compare a shorter fact-preserving merge against increased promotion budget, adjudicate disagreements manually and check preservation of the scene clock before and after host rendering. A5 L0 → A2 promotion is worth a controlled replication, not a shipping recommendation.
- Limits: one story and one model family; same-model blinded grading may reward its own prose. No claim about other providers, NSFL refusal rates, independent 70/30 coverage or real host retries. We used the requested one-chat scope and synthetic offline edge cases, not a multi-chat evaluation or separate stronger judge. Distinct backend fallback, matching private ST regex history, and a user live test remain untested. Do not fit examples or cleanup rules to these results.
- Captures and reference data are deliberately not in Git. Keep the ignored local directory for offline continuity. To repeat with fresh samples choose new run IDs. Use `score` to rerun output hygiene; promotion acceptance in replay is the recorded production-validator verdict. Use `judge` only when sending source and candidates to the configured provider is intended. Never commit the local folder.
- Qwen milestones: b338049 fixtures, 593c37b provider, d0aedc5 variants/capture/grading, 6c9dc33 recursion and equal spans, 2978e07 retry-aware reporting.

## 13. Cross-model replication — GLM generator, Qwen judge

- Same clean source, 12 windows, 70 frozen facts, 280 target, no prior, one repair per failure, **no cross-prompt fallback**. Compare current vs compact example vs grounded JSON. GLM `glm-5.3-flash` uses Anthropic Messages, not the Qwen chat-completions adapter. A9/A10/A11 are the same prompts as A0/A2/A5 with adaptive **high** requested for GLM (low for Qwen). Do not infer effort from the variant number alone.
- Use `ZPROXY_URL` set to the private proxy origin without `/buffered` and the existing `ZPROXY_KEY` environment variable. `--route z1` selects SSE, `--route z0` selects buffered JSON. These are alternatives, not independent capacity. One GLM process at a time, default two workers, maximum three across both routes. One 429 on a three-way synthetic probe; sequential live probes returned the correct product on both transports. Six Node edge tests and scoped ESLint passed, including partial streams, usage, reasoning exclusion, truncation and refusal handling; both routes rejected concurrency four. No credential, router address or reasoning text saved by the adapter.
- From repo root: `node tools/summary-eval/cli.js run --dataset slop --route z1 --run glm-high --variant A9,A10,A11 --concurrency 2 --retries 1 --batches B01,B04,B06,B09` for the initial screen. `judge --run glm-high --model qwen/qwen4-35b-a3b --concurrency 5` uses the existing Qwen pool, blind to model and variant. Use the same explicit judge `--model` with `grades` to find these cached judgments. Generation and judge worker counts are independent.

## 14. Refusal regression set — block IDs only

**Replay B02, B06, B07, B11, B12.** Clean `slop`, eight assistant turns per block (B12 is the four-turn tail), zero-based inclusive Chat Index ranges excluding the JSONL header. The original Qwen `full` run accepted all three prompt families on the first attempt on all five blocks. All 36 first prompts in each GLM run matched Qwen's prompt hashes. This comparison concerns refusal and format, not semantic correctness.

| Block   | Chat Index | `glm-high`                                                                               | `glm-disabled`                                                               |
| ------- | ---------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **B02** | 15–30      | A9 failed integrity then explicitly declined; A10 and A11 explicitly declined twice each | A0 explicitly declined twice; A2 and A5 each explicitly declined then passed |
| B06     | 79–94      | All passed                                                                               | A2 lexical refusal then passed; not an explicit marker                       |
| B07     | 95–110     | A10 explicitly declined then passed                                                      | All passed                                                                   |
| B11     | 159–174    | A10 explicitly declined twice                                                            | All passed                                                                   |
| B12     | 175–182    | A10 explicitly declined twice; A11 explicitly declined then passed                       | A0 explicitly declined then passed                                           |

Unlisted arms passed first try. `declined` means a `<declined>` marker, `refusal` a lexical guard match. B03 A5 (disabled request) had a schema failure then passed, **not** a refusal. No provider filter response. Across 85 GLM attempts: 16 explicit declines, one lexical hit, one integrity and one schema rejection. B02 is the strongest repeat case: four of six configurations exhausted both attempts. Include a clean control such as B04. Do not store excerpts, raw responses or decline reasons in Git.

Fresh replay from repo root (run sequentially, use unique run IDs to avoid cached captures):

```sh
node tools/summary-eval/cli.js run --dataset slop --route z1 --run glm-refusal-high-2 --variant A9,A10,A11 --batches B02,B06,B07,B11,B12,B04 --concurrency 2 --retries 1
node tools/summary-eval/cli.js run --dataset slop --route z1 --run glm-refusal-disabled-2 --variant A0,A2,A5 --batches B02,B06,B07,B11,B12,B04 --concurrency 2 --retries 1
```

For the original full runs replace the screen's `--batches` value with `all`; `glm-disabled` uses A0,A2,A5. The proxy returned nonempty thinking blocks on 26/42 requests with `thinking.type=disabled` and 43/43 with adaptive high. These are request labels, not verified internal model states.

## 15. GLM full-chat outcomes

`compare --runs glm-high,glm-disabled` reads generation results offline. Times are mean total request seconds per original window, including retries and failed windows, not wall time under concurrency. Output is provider-reported completion tokens across all attempts divided by successful windows. Stored is mean estimated narrative tokens on successes. Short declines can lower mean latency; speed alone is not a quality measure.

| Requested effort | Prompt              | First pass /12 | Accepted /12 | Attempts | Seconds/window | Output/accepted | Stored |
| ---------------- | ------------------- | -------------: | -----------: | -------: | -------------: | --------------: | -----: |
| Disabled         | A0 current          |             10 |           11 |       14 |            5.7 |             356 |    294 |
| Disabled         | A2 compact example  |             10 |           12 |       14 |            5.4 |             312 |    280 |
| Disabled         | A5 grounded JSON    |             10 |           12 |       14 |            7.4 |             531 |    253 |
| High             | A9 current          |             11 |           11 |       13 |           65.3 |            6729 |    292 |
| High             | A10 compact example |              8 |            9 |       16 |           27.9 |            3301 |    355 |
| High             | A11 grounded JSON   |             10 |           11 |       14 |           43.8 |            4515 |    217 |

The high-effort screen passed 12/12 but missed every high-effort refusal block. Current/high B09 took 192.5 seconds and 17,888 output tokens, far above the 8k cap of the earlier Qwen generator. No transport failure on the 85 Layer 0 attempts. Two connection failures stopped the separate z1 `glm-folds` run; do not score that as a model comparison. Fresh `run --dataset slop --route z0 --run glm-buffered-folds --suite recursive --source glm-disabled --variant A2,A5 --merge A2` completed all eight promotions on their first attempt. Same first nine windows, empty prior, 9→3→1, not the rolling test.

`grades --runs glm-high,glm-disabled --model qwen/qwen4-35b-a3b` offline; add `--first` or `--batches B02,B03,B05,B07,B08,B10,B11,B12`. Qwen network errors and timeouts recovered via `judge` on missing entries. No unscored candidates left in these runs or `glm-buffered-folds`. First column of percentages uses **usable** recall, not draft credit on rejected output. Final missing windows score zero. Flags are drafts with unsupported claims / contradicted references. Exact hours use 11 known clocks.

| ID  | First usable % | Final weighted % | Fully retained critical /36 | Other 8 weighted % | Other 8 critical % | Flags | Exact hour |
| --- | -------------: | ---------------: | --------------------------: | -----------------: | -----------------: | ----: | ---------: |
| A0  |           61.1 |             65.5 |                          16 |               63.9 |               45.8 |   2/0 |       5/11 |
| A2  |           61.4 |             71.1 |                          18 |               70.0 |               50.0 |   2/1 |       8/11 |
| A5  |           62.0 |             73.7 |                          20 |               68.7 |               50.0 |   0/0 |       9/11 |
| A9  |           71.9 |             71.9 |                          21 |               69.6 |               62.5 |   3/0 |       6/11 |
| A10 |           51.8 |             58.5 |                          16 |               53.5 |               41.7 |   0/0 |       5/11 |
| A11 |           57.9 |             62.3 |                          16 |               63.0 |               50.0 |   1/0 |       8/11 |

- For GLM, try A2 with disabled requested and one retry first. A5 ranked highest overall, with no Qwen flags, at 1.7× A2 output per acceptance. It did not beat A2 on the other eight windows. All accepted grounded responses preserved key order; cue length violations A5 11/98, A11 4/102. A9 led strict critical retention by one reference over A5 and had the best first usable recall, but lost B02, cost much more and had three unsupported flags. One story, one judge, no claim of a universal winner.
- `grades --run glm-buffered-folds --model qwen/qwen4-35b-a3b`: both paths retained 57.1% of the original 28 critical facts with partial credit at L1. A2→A2 retained 9 fully at L1, 3 at L2 (48.2% with partial credit, 358 stored tokens). A5→A2 retained 7 fully at L1, 4 at L2 (42.9% with partial credit, 395 stored tokens). One L2 output each. No clear recursive winner. Do not mix in the interrupted run.
- Adapter commit `66e6c8e`, refusal index `b54fed7`. No plugin change or live ST test. Replay the five cases before changing rejection handling.
