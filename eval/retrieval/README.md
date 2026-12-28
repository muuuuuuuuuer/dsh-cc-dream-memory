# Local note retrieval

Run `node eval/retrieval/run.mjs` from the repository root. Add `--wiki`, `--wiki --held-out`, or `--history` to select a corpus. Use `--details` for each query. The runner measures local note search only. It does not call a model or test real task completion.

## Foreground search and abstention

Add `--agent` to invoke each tree's registered `memory_search` with only the query, default five results, and fixture host services. Without this flag the runner requests three results directly from the store. Use `--reference <directory>` to pair a previous source tree with the current one. Each tree must include its own `src/` and `package.json`. The two synthetic corpora `--independent` and `--transfer` include questions with related material but missing answers.

```sh
node eval/retrieval/run.mjs --agent --independent
node eval/retrieval/run.mjs --agent --transfer
node eval/retrieval/run.mjs --agent --wiki --held-out
node eval/retrieval/run.mjs --agent --routing --details
```

The 20 synthetic questions in `--routing` cover project terminology, scope, excerpt placement, missing details and unbridged paraphrases. Use `--reference <directory>` to score a previous working tree on the same inputs. The glossary is part of the note corpus. The runner passes no expansions or answers to the tool. For labeled excerpts, `snippets` counts queries where a requested file also contains the required substring in a returned excerpt. A file match alone does not earn that credit. The same flag works with the two-pass reviewer below. These are targeted regression cases, separate from the six older suites.

`search` counts returned items. `withRelated` also counts every weak file pointer, including those on negative queries. `followUpPointers` counts navigation links separately, including repeated links in different items. Neither ranking credits a next hop as an answer. A candidate is a lead for inspection. Top-1 and reciprocal rank credit accepted alternatives. Recall@3 counts required files only. Track both unanswerable queries with any results and answerable queries with no results. Tool failures abort the evaluation.

### Two-pass review replay

1. Run `node eval/retrieval/review.mjs --prepare review-example --transfer` with a fresh directory name. The fixture records the actual review prompts in `eval/runs/review-example/` without making model requests.
2. Give a reviewer only the shuffled `tasks-NN.json` files. Withhold the private index, labels and source. Each `answers-NN.json` must be an array of objects shaped like `{"task":"…","matches":[{"id":0,"quote":"…"}]}`. Use an empty array of matches when the question lacks support.
3. Run `node eval/retrieval/review.mjs --score review-example --transfer`. Replay checks the corpus, prompts, task correspondence and input order, then lets the tool validate each response. Report invalid reviews separately from abstentions. Review calls may be fewer than questions because the tool can find no eligible candidates.

Use the same corpus flags for both passes. Keep answer files outside the plugin. A replay measures retrieval with that reviewer on those examples. The [comparison report](../../docs/reports/2026-12-26-semantic-search.zh.md) separates these results from offline DSH checks.

For an optional dense retrieval comparison, run `python -I -B eval/retrieval/e5-baseline.py` with PyTorch, Transformers, safetensors and a cached multilingual-e5-large snapshot. Set `E5_MODEL_DIR` to override the cache path. This CPU-only evaluation disables network access and has no effect on the plugin.

## Historical local comparison with `2f0fd6d`

Use `--reference <path>` with an unpacked copy of that commit. Each row below uses one pass on identical fixtures. Every reported value matched the reference.

| Corpus | Top result accepted | Mean Recall@3 | Negative queries with a hit | Irrelevant results across all slots |
| --- | ---: | ---: | ---: | ---: |
| Notes | 14/14 | 100% | 0/6 | 1 |
| Wiki | 29/29 | 98.28% | 0/3 | 32 |
| Wiki held out | 22/23 | 100% | 2/2 | 29 |
| History as notes | 22/22 | 85.91% | No negative cases | 9 |

The held-out staging email query ranked the cluster note ahead of the email provider. The GraphQL cache and reimbursement questions both returned unrelated notes. Treat a search hit as a lead and check the original text.

`--history` converts the supplied conversations to note bodies and excludes questions marked `_abs`. It cannot measure execution evidence. For original tool calls, results, isolation and source checks run `node --test test/tool-evidence.test.mjs test/manual-memory.test.mjs`.
