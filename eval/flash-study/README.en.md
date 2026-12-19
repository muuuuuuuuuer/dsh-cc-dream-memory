# What if DeepSeek Flash sees just two rows?

[中文](README.md) · [Methods and data dictionary](METHODS.md) · [Tasks](data/tasks.jsonl) · [Verifier](verify.mjs) · [MIT](LICENSE)

We tried two ways to answer questions about a table. In **B**, DeepSeek Flash saw the full table as prose and wrote the final JSON. In **H**, it saw the task, row count and first two rows and wrote JavaScript. A local runtime executed the program on the full table and returned the result directly.

On 16 table and scheduling tasks, each run twice, **H used 42,001 tokens against B’s 198,667, a 78.9% reduction**. Both made 32 model requests. Strict passes went from 28/32 to 32/32. On eight new tasks, H passed 12/16. All four misses came from a sorting error.

![DeepSeek Flash at high effort. On tables, direct answers passed 28/32 and local program output passed 32/32. On the second set the scores were 7/16 and 12/16.](figures/en.png)

## A missing pair of brackets

In `rec1-1-B`, the API consumer expected an array containing a table of group statistics and the winning group. Flash returned this valid JSON.

```json
[["A",13,12832188,19],["B",14,13117972,7],["C",9,20785520,36],["D",9,19877252,36],"B"]
```

The required output was also valid JSON.

```json
[[["A",13,12832188,19],["B",14,13117972,7],["C",9,20785520,36],["D",9,19877252,36]],"B"]
```

The first answer has five top-level elements. The consumer expects two. **Three of B’s four table failures had the right numbers and strings in the right order, with only array delimiters differing.** In the fourth, B counted 27 qualifying files where the reference counted 28. The evidence for better formatting and lower token use is stronger here than the evidence for better arithmetic.

## Code can produce a convincing wrong answer

On the follow-up set, four H programs took the element at rank `ceil(0.9 × n)` without sorting successful requests by elapsed time. Each program ran and returned the expected types.

For order-independent questions, we reran 48 saved programs from three arms on reversed inputs. Eleven changed their answers. All eleven were wrong. A generic review corrected nine. Pointing out that reversing the rows changed the result corrected all eleven.

We devised this check **after observing the failure**. On eight new data slices with more explicit sorting instructions, all four configurations passed 24/24, with and without the reversal check. That follow-up showed no incremental benefit. Reversing the rows is inappropriate when the first row carries special meaning, as in our queue assignment tasks.

## What else did we learn?

| Question | Observation | Scope |
|---|---|---|
| Better prompts? | With natural language, passes rose from 90/144 to 99/144. | 48 tasks, three runs each. The gain disappeared with the event notation. |
| Shorter records? | For long logs, both formats passed 36/36. Event notation used 22.35% fewer tokens. | Across phase one’s entire held-out set the reduction was only 0.78%, with about 11% higher estimated fees. |
| More reasoning? | Low, high and max passed 27, 28 and 27 of 32 table runs. | No consistent advantage for maximum effort. |
| Code repair? | Structured tickets and a public test tool passed 12/12. B passed 9/12, or 10/12 after retrying a dropped request. | Six function-level tasks. The structured arm consumed 2.26× the reported tokens of B. |
| Durable memory? | B stored all 240 target records but failed two of twelve eight-session chains at readback. | Storage integrity and correct downstream use need separate checks. |

The two phases used the API model name `deepseek-flash`. The second reused the [B system prompt](prompts/B.txt) selected in phase one. Both B and H started at high reasoning effort. H changed data exposure, execution and serialization together. This comparison cannot isolate the effect of any one change.

We used the Git history of [dsh-cc-dream-memory](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory), observed API usage and timing records, and designed workloads including simulated concurrent edits. The results apply to these tasks. We did not observe the model’s internal reasoning language or change its weights.

## Verify offline

From this directory, with Node.js 24.14.1 as tested, run the following command. It requires no dependencies or API key and never executes model-generated code.

```sh
node verify.mjs
```

This checks the accounting ledger, independently computes 24 reference answers and rescores 368 outputs. For optional H replay, inspect the [saved programs](data/programs.jsonl) first. Installation needs npm access.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node replay.mjs
```

QuickJS/WASM executes 49 recorded candidates for 48 runs, including one retry. Replay reproduced all 48 delivered results, including the four errors. Neither check calls a model. The [calculator](src/calculator.mjs) accepts an injected chat client. Review sample rows and error feedback before sending real data to any provider.

The release includes task inputs, final table outputs, per-request counts, prompts, verification code and H programs. Private chats, complete API transcripts, raw tool returns and live configuration are excluded. For other suites, readers can recompute aggregate metrics from the recorded judgments. The full host experiment cannot be reconstructed from this package alone.
