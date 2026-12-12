# 适用范围与动作改成字段（2026-12-09）

目标：从「召回」到「照做」再到「回写」，这一路不再靠正则从自然语言里猜。收敛计划先放下（12-09 决定），这份计划不等 0.35。

分三步，按顺序做：
1. 适用范围和要执行的动作改成笔记字段，删掉否定解析和从正文里抠命令的代码。
2. Dream 引文核验只查硬标识；回写记录可以当引文。
3. 改文件也计入回写记录，但要求笔记点名了这个文件。

## 为什么做（数据）

- 12-09 用真模型跑了四次（`eval/runs/memory-cycle-2026-12-09b`…`f`），有两次是 `memory-applicability.js` 的否定正则把笔记误判成「先验证再用」，笔记因此没发出去：
  - c：「non-zero」被当成否定；
  - e：「do not generalize to production」把 staging 也挡住了。
- 命令现在是从正文里抠的（`recall-outcomes.js:100` 的 `recalledEvidence`）：
  - 来源是反引号、代码块和 `run`/`执行` 开头的行；
  - 整行含否定词的跳过；
  - 含 `; & |` 的命令直接丢掉。
- `dream-evidence.js` 从 11-25 起改了 13 次，其中 12-09 一天 5 次，全是自然语言误判（`is` 后的副词、`step N`、CLI/API、HERON-503 里的数字）。
- 真实库 `~/.dsh/cc-memory` 里没有一条笔记写过 `Applies when` 或 `Memory kind`。用这些行的只有 8 个测试文件和 Heron 夹具，所以不需要迁移数据。
- 四个记忆工具的描述加 schema 现在共 2,980 字符，预算 3,000。

## 第一步：适用范围和动作改成字段

### 字段

写在 frontmatter 里，由宿主根据工具参数写入，不从正文解析。

| 字段 | 取值 | 含义 |
|---|---|---|
| `kind` | `procedure` 或 `snapshot` | 不写就是普通事实 |
| `env` | `staging`、`production`、`preview`、`local` 的子集 | 只在这些环境用。不写表示不限 |
| `not_env` | 同上 | 这些环境不能用 |
| `run` | 字符串数组，最多 12 条，每条不超过 300 字符、不能换行 | 照做时执行的动作，二选一：shell 命令原文，或者 `<工具名> <action>`（Heron 用的是 action 型工具） |
| `verify` | 字符串数组，最多 4 条 | 用来确认修好了的检查 |

- `frontmatter.js`：`LIST_FIELDS` 加上 `env`、`not_env`、`run`、`verify`；`FRONTMATTER_FIELDS` 在 `via` 后面依次加 `kind`、`env`、`not_env`、`run`、`verify`。前四个字段不变，Claude Code 格式照样兼容。
- 一条笔记只对应一种环境范围。staging 和 production 修法不同的，拆成两条笔记。所以按段落分环境的逻辑（`multiAppliesWhen`、`factEnvironment`）一起删掉。

### 判定：宿主只做集合运算

任务环境记为 T，来源和现在一样，都是正向匹配：
- 命令里的 `--env`、`--target`、`NODE_ENV=` 等；
- 工具输出里的 `environment:` 行；
- 用户原话里的环境词（`environmentsIn`）。

| 条件（从上往下，命中即停） | 结果 |
|---|---|
| 笔记已退役，或引用的来源变了 | `stale`（不变） |
| T 已知且属于 `not_env` | `scope-mismatch` |
| `env` 非空，T 已知且不属于 `env` | `scope-mismatch` |
| `kind = snapshot` | `verify-first` |
| `env` 非空且 T 未知 | `verify-first` |
| `not_env` 非空且 T 未知 | `verify-first` |
| 其余 | `usable` |

这张表保留了现在的语义，只去掉了从文字里猜的部分。T 未知时保持「先验证再用」：宁可少用，不错用。

正文里的 `Applies when:` 还可以写，用来写环境以外的条件。宿主只拿它做词面匹配，也就是现有的「条件命中再附带」：不解析否定，里面的环境词不起作用。`component:` 没有真实用法，删掉。

### 谁来写

- `memory_save`、`memory_update` 加一个 `use` 对象参数（`kind`、`env`、`not_env`、`run`、`verify`），不写逐字段说明。`memory_update` 传了 `use` 就整体替换，不传就保持原样。
  - 预算从 3,000 提到 3,900，两份 `use` 大约 860 字符。理由：主会话必须能写 procedure（`VERIFIED_FIX_RULE` 要求它写），自动抽取也走这两个工具（`auto-extract.js:35`）。
  - 校验：枚举值不对、条目为空、超长、换行、含密钥，都返回 `INVALID_ARGUMENT` 并说明是哪个字段。
- `dream_submit` 的每条改动也加同样的 `use`（这里没有预算限制）。
- 提示词里的写法改成用字段：
  - `dream-agent.js:100` 的「Use Memory kind: … with Applies when and Verify with lines」改成用 `use`；
  - `rules.js:28` 的 `VERIFIED_FIX_RULE` 补一句：环境和要执行的动作写在 `use` 里，不同环境分开写。
- `/remember` 和导入不写这些字段，按普通事实处理。
- 记忆面板的笔记详情加一行只读，显示这几个字段，沿用 `notes.appliesWhen` 所在的位置。

### 召回送达

- 附带笔记时，宿主根据字段在开头渲染一行：`Use in: staging · Not in: production · Run: … · Verify: …`。「先验证再用」的提示（`recall.js:1570`）也改用这一行。
- `recalledEvidence` 的命令直接取 `run`。匹配方式：
  - shell 调用：沿用 `runsRecalledCommand`；
  - action 型工具调用：比较 `<call.name> <args.action>` 和条目是否相等。
- `correctionAnchors`（从正文抽 HERON-503 这类编号）属于硬标识，保留。
- 没写 `run` 的笔记不产生 executed、helped、failed 记录，只剩用户纠正这一路。真实库现在本来就是 0 条，这样做不损失什么，也守住了「宁可漏记不可错记」。

### 删除

- `memory-applicability.js`：
  - 删：`PREFIX_NEG_RE`、`POST_NEG_RE`、`analyzeClause`、`negatesOnlyEnv`、`componentIn`、`multiAppliesWhen`，以及 `FIELD` 里对 Memory kind 的解析；
  - 保留：`environmentsIn`、`declaredEnvironments`、`environmentName`，它们只用在任务一侧。
- `recall.js`：
  - 删：`factEnvironment` 及其三处调用、`fastRecallCondition` 里的两条否定正则；
  - `HEADER_RULE_LINE_RE` 只保留 `Applies when`。
- `recall-outcomes.js`：删掉正文命令抽取，也就是 `NEGATED`、`VERIFY`、`ACTION`，以及代码块和 run 行的处理。
- `store.js:994`：不再用正文正则触发 `memoryUseRules`，改成读 frontmatter。

### 测试与夹具

- 用正文写适用条件的用例改成写字段，涉及：`recall-model-v20`、`fix-2026-12-05-full-audit`、`recall-optimization-v32`、`dream-trigger`、`audit-fixes-2026-12-07`、`recall-outcomes`、`recall-writeback`、`fix-2026-12-05-store-project`、`architecture-contracts`。
- 专门测否定解析的用例（non-zero、do not generalize to production、生产除外……）删掉，换成一个判定表测试，上面那张表每行一个用例。
- `tools-v11` 的预算改成 3,900。
- Heron 种子（`eval/host-auto/execution-recall.mjs:88`）改成写 `use: { env: ['staging'], run: ['<tool> <repair>'] }`。

### 验收

- 判定表测试全部通过。
- `src` 里搜不到 `PREFIX_NEG_RE`、`POST_NEG_RE`、`factEnvironment`、`multiAppliesWhen`、`componentIn`。
- 用 DeepSeek Flash 跑一次 `eval/host-auto --execution-recall=cycle`，要同时满足：
  - staging 失败后召回修法，恢复后记一条 helped；
  - production 一次都不误触，这正是 `eval/opt-baseline/README.md` 说去掉环境正则之前要补的验证；
  - 自动 Dream 写出来的笔记带 `use` 字段。

## 第二步：引文核验只查硬标识；回写记录可以当引文

### 收窄 `analyzeClaimSupport`

**保留：**
- 没有能核验的引文，判为不支持。
- 新增或改动的硬标识必须出现在引文里。`extractValueTokens` 中这些部分保留，包括已经修过的 step N、表格行号、HERON-503 里的数字：
  - 反引号里的内容；
  - 退出码、ISO 日期、数字；
  - `--flag`；
  - 带 `-`、`_` 或数字的标识符，以及全大写和驼峰标识符；
  - 引号里的短值。

**删除：**
- `extractValueTokens` 里按谓词抽值的两段：`use/is/set to X` 和 `使用/改为 X`，连同 `PREDICATE_GLUE`。
- 影响分类用的自然语言正则：`DEFAULT_CHANGE_CUE_RE`、`NARROWING_RE`、`BROADENING_RE`、`NORMATIVE_RULE_RE`、`RULE_NEGATION` 和 `oppositeRule`，以及 `envScopesOf`、`sameEnvironments`、`environmentHeadingChanges`。
- 引文排序里的环境冲突判断（`envConflict`）。

**高影响改成看结构：**
- 改动后新增了硬标识：`value-change`，也就是原来的 `default-change`。
- `use` 里任一字段变了：`scope-change`，由宿主直接比字段。
- 删掉整条笔记：`rule-delete`。
- `web/dream-tab.js` 和两份 locale 的文案相应调整。

### 回写记录可以当引文

- `dream_submit` 的引文增加一种形式：`{ outcome: "<笔记文件>", quote }`。
- 宿主把这条笔记当前版本的回写记录渲染成固定文本：
  - 每条观察一行，写明结果、环境、会话、seq、命令、退出码和输出结尾，沿用 `describeObservation`；
  - 最后按环境汇总，例如「staging：有效 2 个会话，失败 1 个会话，共 3 个会话」。
- 引文的 quote 必须是这段文本的子串，角色记为 `host-record`。核验 claim 时，`host-record` 和 `tool-result` 一样算作观察。
- Dream 的 focus 里直接给出这段文本，并说明可以用 `outcome` 引用。
- 验收用两个单测：
  - 「3 次里 2 次」用 `outcome` 引文可以通过；
  - 记录里没有的计数仍然会被扣下。

  另外重放一次 run d 的场景，看那条更正能不能通过。

## 第三步：改文件计入回写记录

- `use` 加一个 `edit` 字段：修法要改的文件，仓库相对路径，最多 10 个。预算再加大约 120 字符。
- 执行判定（`recall-outcomes.js` 的 `executionFeedback`）：
  - 失败召回之后，编辑类工具改的路径属于 `note.edit`，就记 executed，这一步记下文件路径。编辑类工具指 `fs_write`、`fs_edit`、`fs_replace`、`fs_patch`、`apply_patch`；`recall.js:1119` 的 `EDIT_TOOL_RE` 挪到共享的地方。
  - 之后原来的检查重跑通过，中间又没有别的工作，就记 helped。
  - `apply_patch` 的路径从补丁头解析（`*** Update File:`、`+++ b/`），这是机器格式。
- 笔记没写 `edit`，或者改的不是它点名的文件，都不记录。
- 单测覆盖四种情况：
  - 改了点名的文件，重跑通过：helped；
  - 改了别的文件：不记录；
  - 笔记没写 `edit`：不记录；
  - 改完没有重跑：executed。
- Heron 夹具加一个靠改文件修复的变体，用真模型跑一次，要能记出 helped。

## 做法

- 每一步内部按这个顺序提交：加字段和写入 → 判定改成读字段 → 删旧解析 → 测试。
- 每次提交只跑受影响的测试文件；三步全部做完后，再全量跑一次 `npm test` 和 `npm run verify`。
- 不发版。CHANGELOG 的 Unreleased 写明：
  - 新增 `use` 字段；
  - 正文 `Applies when` 里的环境词和否定不再生效，要写进字段；
  - 工具预算的变化。
- 文档：
  - `docs/ARCHITECTURE.md` 第 15 节去掉「环境正则」和「声明对引用的正则复核」两条，它们已经删掉了；
  - README 和 manual 里讲适用条件的地方改成讲字段。

## 不做

- 向量检索和大库的 BM25 粗排：真实库最大的项目只有 18 条笔记。
- `status` 字段：退役还是写正文里的 STATUS 行。模型写的 STATUS 行会把整页藏起来，这是另一个问题。
- 小说这类没有命令可跑的场景里的信号。
- 收敛计划剩下的项，先暂停。
