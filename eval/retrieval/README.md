# Local note retrieval

Run `node eval/retrieval/run.mjs` from the repository root. Add `--wiki`, `--wiki --held-out`, or `--history` to select a corpus. Use `--details` for each query. The runner measures local note search only. It does not call a model or test real task completion.

## Local comparison with `2f0fd6d`

Use `--reference <path>` with an unpacked copy of that commit. Each row below uses one pass on identical fixtures. Every reported value matched the reference.

| Corpus | Top result accepted | Mean Recall@3 | Negative queries with a hit | Irrelevant results across all slots |
| --- | ---: | ---: | ---: | ---: |
| Notes | 14/14 | 100% | 0/6 | 1 |
| Wiki | 29/29 | 98.28% | 0/3 | 32 |
| Wiki held out | 22/23 | 100% | 2/2 | 29 |
| History as notes | 22/22 | 85.91% | No negative cases | 9 |

The held-out staging email query ranked the cluster note ahead of the email provider. The GraphQL cache and reimbursement questions both returned unrelated notes. Treat a search hit as a lead and check the original text.

`--history` converts the supplied conversations to note bodies and excludes questions marked `_abs`. It cannot measure execution evidence. For original tool calls, results, isolation and source checks run `node --test test/tool-evidence.test.mjs test/manual-memory.test.mjs`.
