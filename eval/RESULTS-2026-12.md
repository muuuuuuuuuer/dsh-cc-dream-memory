# December 2026 evaluation results

## Dream QA

On December 5, DeepSeek Flash answered 14 frozen synthetic cases under two conditions. Each condition ran three independent repetitions. Every trial started in a fresh workspace with the same fixture for that case. Dream trials reran consolidation and applied the eligible changes before answering. Both conditions used temperature 0 and thinking disabled.

| Measure | Plain memory | Dream |
|---|---:|---:|
| Basic questions passed | 9/9 | 9/9 |
| Hard questions passed | 12/33 | 32/33 |
| Cases passing all three repetitions | 7/14 | 13/14 |
| Sufficient target evidence delivered directly | 15/36 | 31/36 |
| Mean tokens per answer trial, including selection | 3,334 | 3,094 |
| Mean tokens per end-to-end trial, including scoring | 4,211 | 49,526 |

Dream produced 73 proposals, applied 69 changes and held 4. These scores characterize answers to the supplied cases under the evaluation's adoption and scoring procedures. Repetitions reuse the same questions. The fixture contains 11 hard and 3 basic cases.

The runner, [`eval/paired-baseline/`](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/tree/2c2d409/eval/paired-baseline), has been removed from the working tree. To reproduce, check out commit 2c2d409, set `DEEPSEEK_API_KEY` and run `node eval/paired-baseline/run.mjs --mode both --tag reproduce --repeats 3`. The runner writes per-question results and reports beneath `eval/runs/paired-baseline/`.

## Historical maintenance

On December 5, a separate DSH experiment replayed selected historical materials for six maintenance tasks. Each condition ran twice per task in an isolated checkout of the historical parent revision. The Dream condition used the same starting extraction as automatic memory and applied reviewed proposals when available.

| Measure | Memory off | Automatic memory | Automatic memory + reviewed Dream |
|---|---:|---:|---:|
| Original checks passed | 8/12 | 9/12 | 7/12 |
| Functional review passed | 10/12 | 10/12 | 10/12 |

Functional review applied the same revised acceptance criteria to each condition. It checked benign output-format variations and verified the pinned install instructions in temporary DSH profiles. The sample leaned heavily toward installation and repository maintenance, and only one task gained an accepted Dream note. The aggregate is published here because reproducing the original replay requires private historical material.

## Game pilot

A separate browser-checked game pilot stopped at its first phase. In all three valid attempts, the host agent wrote all four intended conversation-only conventions into the repository, so the later treatment and comparison phases did not run.
