# Methods and data dictionary · 实验说明

[中文摘要](README.md) · [English summary](README.en.md) · [MIT](LICENSE)

## Study design

All recorded calls used the API name `deepseek-flash` on 2026-12-17. All 6,952 responses with usage had the same reported fingerprint, `73542ed2c8053d571c85d712aa4ac397`. A fingerprint does not establish identical model weights. This was an independent evaluation using the [memory plugin](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory) at a local 0.37.1 working copy based on [0c91f02](https://github.com/muuuuuuuuuer/dsh-cc-dream-memory/commit/0c91f02767ba69780c54f6ac74a794581263a1e9), with uncommitted changes.

Codex organized the experiments, implemented candidate strategies and checked failures. Flash proposed candidate changes from development feedback and performed the evaluated tasks. Local code scored outputs. No model judged the main results. The study was exploratory, unblinded, and limited to one project. Real measurements and Git metadata were used to design controlled tasks. Some tasks share templates and underlying logs.

The current release is an offline research artifact. It contains the exact data needed to recompute the main table and transfer scores, plus reduced ledgers for other experiments. It does not reproduce a provider’s sampling process, the entire original development environment or a live host.

## Primary comparisons

In phase one the original memory policy [A](prompts/A.txt) and a revised policy [B](prompts/B.txt) were crossed with natural language and an [event notation](prompts/v3.txt). The held-out set used 48 tasks × three rounds per condition. The natural language arms were A and B. The event arms were C and D. Input ordering and the 8,192-token per-call ceiling mattered. All four arms failed all planning runs under that ceiling. A later one-round check at 32,768 tokens passed 24/24 planning runs. This follow-up was not substituted into the main score.

Phase two reran B. All arms retained its system prompt, with a separate [write policy](prompts/B-write.txt) for authorized memory updates. Thinking was enabled. The requested per-call output limit was 393,216 tokens. The experiment had no additional cumulative output-token cap. It allowed up to 12 requests and 48 explicit tool calls per session. There was no sampling seed, temperature or top-p override. Order rotated by task and round. Runs were concurrent, so latency and prefix-cache hits were not controlled. The [provider API reference](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) describes the output ceiling.

For the main comparison, B received the entire table rendered in Chinese sentences. H received the task, row count and first two rows as JSON. H wrote a function body with access to the full local table via `rows`. The runtime serialized its return value. A syntax, runtime or type failure could trigger one escalation to max effort. H used no escalations on the 32 table runs and one on the 16 transfer runs. Both arms used high effort on the first call. See [first-message templates](src/prompts.mjs). All 96 first user messages were checked against the local records. No reference answer was in those messages. The first two rows may reveal actual data. They should not be treated as anonymized samples in another deployment.

| Arm | Input and execution | Effort | Table passes / 32 | Input | Output | Total | Transfer passes / 16 |
|---|---|---|---:|---:|---:|---:|---:|
| B | Prose, direct JSON | high | 28 | 72,444 | 126,223 | 198,667 | 7 |
| L | Prose, direct JSON | low | 27 | 72,444 | 129,615 | 202,059 | — |
| M | Prose, direct JSON | max | 27 | 72,444 | 169,374 | 241,818 | — |
| P | CSV, direct JSON | high | 29 | 36,582 | 131,710 | 168,292 | — |
| T | Prose, optional JS tool, model writes answer | high | 27 | 333,528 | 72,468 | 405,996 | — |
| S | CSV, optional JS tool, model writes answer | high | 24 | 248,899 | 72,457 | 321,356 | 12 |
| X | Full JSON, return program output | low | 32 | 55,996 | 47,892 | 103,888 | 13 |
| R | Two sample rows, return program output | low → high on error | 32 | 15,795 | 30,537 | 46,332 | 12 |
| H | Two sample rows, return program output | high → max on error | 32 | 14,948 | 27,053 | 42,001 | 12 |

**H was one of three arms with perfect table scores.** It used the fewest reported tokens there. X scored one more pass than H on the second set. The comparison is selected from multiple arms. The table inputs ranged from 10 to 96 rows. The transfer inputs covered four Git dependency graphs and four sets of timing measurements with 62–144 rows. The graphs include only the supplied relative import edges. Program results use tokens for generated code but do not include a price for local CPU work.

For each of the 16 table tasks, compare the two-round pass counts. H won four tasks, tied twelve and lost none to B. On the eight transfer tasks it won four and tied four. An exact two-sided sign test on four non-tied tasks would give 0.125 in either set under independent fair signs. Shared templates and post-selection limit that interpretation further. These are observed differences, not evidence of a universal accuracy gain.

## Scoring and replay

The Chinese task descriptions are the experimental originals. The fields `stage`, `task` and `round` identify matched runs within a phase. Submission scoring strips outer whitespace and an optional Markdown fence, parses JSON, and compares values, order and nesting. Strings and numbers are distinct. The bracket-only analysis is a secondary diagnostic that leaves the primary judgments unchanged.

[Independent reference functions](src/reference.mjs) compute costs with integer weights, pair by task and round, count ranks for P90, enumerate balanced assignments and use forward graph search. For queue tasks the first row belongs to one specific queue. Input reversal would change the problem. The calculation weights in the task prompts are exercise units and should not be used to price the API.

| Public file | Scope |
|---|---|
| [trials.csv](data/trials.csv) | One row per recorded run or overhead item. Unique key is phase + stage + id. Pass is 1 or 0. Blank denotes proposal or calibration overhead. Historical score corrections are included. |
| [requests.csv](data/requests.csv) | One row per model request. Join by phase + stage + id. Turn and call are one-based. Cached input is included in input. Output includes provider-reported reasoning tokens. Blank usage means a dropped connection. Tools counts explicit function calls. |
| [tasks.jsonl](data/tasks.jsonl) | All 24 table and transfer questions, input rows and answer keys. Some inputs contain pass flags from a previous experiment as the subject of a new calculation. |
| [answers.jsonl](data/answers.jsonl) | All 368 submitted strings for the two sets, including malformed JSON. The verifier never executes them. |
| [programs.jsonl](data/programs.jsonl) | All 49 H candidates for 48 deliveries, including an initial invalid program. Introduced in this release as text for opt-in replay. |
| [calculator.mjs](src/calculator.mjs) | A reusable adapter with an injected chat client, a caller-provided result contract and an optional order check. The original scoring run did not enable that optional check. |

The optional [replay](replay.mjs) injects recorded answers, never contacts a provider and checks the delivered arrays, including failures. Its shape test is limited to an array because the recorded retry was a syntax error. The live experiment used additional field checks. The [QuickJS wrapper](src/wasm.mjs) runs in a fresh guest without host bindings, with a 24 MiB memory limit, a 512 KiB stack budget and an interrupt deadline. Inspect untrusted programs before execution. Do not use this demo as a security boundary for sensitive data. Dependency licenses are listed in [package-lock.json](package-lock.json). The npm packages themselves are not redistributed.

## Other studies and exceptions

- **Phase 1.** The task rows are distinct from the 19 overhead requests. Historical development cases were used for prompt selection. The main `held` set was not used for that choice. The `transfer` and budget follow-ups are separate. A development scoring correction used the plugin’s current-body parser, and a follow-up corrected a no-op counted as a write.
- **Phase 2 development.** The first five tasks passed in all seven arms. A harder batch exposed failures in grouped accounting. H and R later passed 14/14 each in development. Confirmatory stages used new task instances. The follow-ups reuse the general domain, and some combine earlier usage records.
- **Repairs.** Six function-level adaptations cover command parsing, byte budgeting, number extraction, index summaries and two recall functions. Five Git commits supplied 101 hidden comparisons per round. Parents failed at least one test in every case. A QuickJS character-class compatibility adjustment was applied equally to both revisions. Four network failures counted against B, L, R and H. All four passed in the separate `recovery` stage. With the B retry, B would score 10/12 against S at 12/12. The remaining gap came from the same function in both rounds.
- **Memory.** Each chain used five writing sessions and three reading sessions with fresh plugin runtimes sharing one temporary disk store and a simulated host. Six input sequences ran twice per arm. Every chain included concurrent modification. B and J rewrote text using high effort, with prose or CSV respectively. K and Q selected record IDs for exact append at high or low effort. Memory arm A combined low-effort writing, high-effort reading and a guarded append-only merge. Complete-chain scores were 10, 11, 11, 11 and 12 of 12. This was not a multi-week production deployment. A broken simulated session directory invalidated the initial `memdev` batch. Its costs remain included. Detailed record-retention counts are local audit observations, not re-derivable from the public score flags.
- **Diagnostics.** `external` contains eight follow-up tasks. `rescue` ran two correction prompts on 11 order-sensitive programs selected by a post-hoc check. `invariance` used eight additional inputs with more explicit ordering instructions. Both controls and both treatments scored 24/24. Earlier scores remain unchanged.

## Cost accounting

On the experiment date all requests started during off-peak hours in Beijing. Estimated yuan per million tokens were 1 for uncached input, 0.02 for cached input and 4 for output, per the [published DeepSeek rates](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/). These are usage-based estimates. The five requests without receipts may have incurred additional charges. No account balance, local hardware or orchestration cost is included.

| Phase | Attempts | Missing usage | Input incl. cache | Cached | Output | Known total | Estimated CNY |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1 | 3,514 | 1 | 11,035,673 | 8,827,837 | 3,847,701 | 14,883,374 | 17.7752 |
| 2 | 3,443 | 4 | 6,974,041 | 5,541,830 | 3,228,648 | 10,202,689 | 14.4576 |
| Combined | 6,957 | 5 | 18,009,714 | 14,369,667 | 7,076,349 | 25,086,063 | 32.2328 |

The 78.9% headline refers only to H versus B in the 32 aligned table runs per arm. It is not a saving across all 6,957 requests. The broader ledger includes prompt design, failed attempts, follow-ups and calibration. No single overall success rate is meaningful across these stages.
