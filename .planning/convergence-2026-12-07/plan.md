# 收敛计划（0.34.0 之后，修订版）

准绳：每个部件都要说清它服务闭环的哪一步。闭环是：记住 → 关键时刻召回 → 执行后验证并回写 → Dream 修正和整理 → Wiki 沉淀。说不清的删掉。

做法上的三条：
- 每一项都已经定了做法，没有留给你选的。
- 已提交的东西直接删，不归档、不冻结。git 历史就是归档。
- 只有对外的操作需要你点头（推送、发 npm、删远程分支、删仓库外的目录）。本地能撤回的操作直接做。

数据取自 2026-12-07 的 `feat/wiki-0.28`（`2c2d409`，0.34.0）：
- `src` 加 `web` 共 33,455 行；
- `test` 共 125 个文件、30,825 行；
- `eval` 下已提交 104 个文件；
- 配置项 56 个。

## 相比上一版改了什么

- 「需要你定」清单取消，每一项都写明了做法：
  - `inlineSmallStore` 删；
  - 共享用户笔记选 A；
  - 未提交的评测文件各有处理办法。
- 脚手架登记表从「保留」改为删除。
- 配置目标从 20 项收到 14 项。`secretScan`、`dreamAutoApplySafe`、`dreamAllowDelete`、`dreamReasoningEffort`、`evalMode`、`recallTimeoutMs` 都不再是配置项。
- 原来「支撑：冻结」的部件逐个裁定。删 4 个：会话投影、自动应用、归档提示、脚手架开关。砍 3 个：用量统计、斜杠命令、会话开关。
- 评测从「移到 `eval/archive/`」改为直接删除。
- 测试从「只搬不改、总数不减」改为按约定重写，文件数可以减少。用覆盖率防止漏测。
- 旧格式兼容的最低版本从 0.26.0 提到 0.33.0，项目目录迁移也删。
- 发版从「每周最多一版」改为：0.34.0 先发出去，收敛的全部改动合成 0.35.0 一次发。
- 对外操作从「逐个确认」改为在两个时间点各确认一次。

## 一、核心：只打磨

- 写入：`memory_*` 工具、自动抽取（`auto-extract.js`、`tools.js`、`policy.js`）、`memory-rules.md`（`rules.js`，对应 Claude Code 的 CLAUDE.md）
- 召回：开场召回与失败时召回（`recall.js`、`inject.js`、`memory-applicability.js`、`store-search.js`、`recall-aliases.js`）
- 执行结果回写（`recall-outcomes.js`、`state.js` 的 `recallOutcomes`）
- Dream：影子副本、带引用提交、人审、撤销（`dream*.js`）。其中：
  - `readiness.js` 说明 Dream 为什么没跑；
  - `dream-topics.js` 负责选题，并识别明确的更正。
- Wiki：只作为 Dream 的表示层（`wiki*.js`）
- 面板的审阅与撤销，以及它用的 HTTP 接口（`http.js`）

## 二、其余部件逐个裁定

| 部件 | 规模 | 裁定 | 理由 |
|---|---|---|---|
| Claude Code 记忆导入导出 | `import-export.js` 665 行 | 保留 | Claude Code 用户迁入迁出的入口 |
| 文件锁 | `lock.js` 178 行 | 保留 | 多进程写同一个库 |
| 密钥扫描 | `secrets.js` 191 行 | 保留，删 `secretScan` 开关，固定为 `warn` | 安全默认不该能关；回写记录也靠它隐去密钥 |
| 笔记历史快照（`.history/`） | `store.js` 内 | 保留行为。`keepHistory`、`historyMaxPerFile` 改成常量（开，每个文件 20 份） | 撤销与人工恢复要用 |
| 脚手架登记表 | `scaffolds.js` 116 行，另有 7 个文件里约 42 行开关 | **删**。启发式本身留在代码里。「模型变强后可删」的清单改写成 `docs/ARCHITECTURE.md` 的一节，每条写明文件和函数。同时删 `eval/opt-baseline/ablate.mjs` | 开关只给消融评测用，收敛期不跑收益评测。上一版说保留，现在改了 |
| 会话活动投影 | `projection.js` 101 行 | **删** | 插件里没有任何代码读它，只有 2 个测试在读。宿主如果有地方显示这几个计数，删后就不再显示 |
| 用量统计 | `metrics.js` 479 行 | **砍到 150 行以内**。只保留每条笔记的读取与召回计数，注入排序和 Dream 选题要用。注入次数、搜索次数、忽略次数、召回超时、Dream 提议和应用数，以及设置页的「用量」一块，都删 | 只用来展示，不进闭环。「照做了、有没有用」已经由 `recallOutcomes` 记录 |
| 斜杠命令 | `commands.js` 1031 行 | **砍到 600 行以内**。<br>保留：`/remember`、`/memory status`、`/memory undo`、`/memory session`、`/memory import`、`/memory export`。<br>`/memory dream` 只留 `run`、`status`、`cancel`、`resume`。<br>删除：`/memory search`，以及 `estimate`、`diff`、`switch`、`discard` | `memory_search` 工具和面板已经能搜。Dream 的审阅与应用只在面板做，不维护两套 |
| 会话开关 | `use`、`learn`、`isolate`、`revoke` 共 4 个 | **改成 2 个**：<br>`learn off`：不再从本会话学习，并撤回它已经提供的来源；<br>`isolate on`：本会话完全不用记忆 | `use off`（本会话不自动注入，但工具照用）用得少；不想让本会话用记忆，就用 `isolate on`。`revoke` 并进 `learn off`：「别从这个会话学」本来就包括它已经贡献的部分 |
| 归档提示 | `archiveHintDays` 与 `archiveCandidates` | **删** | 只在 Wiki 健康列表里列出，没有任何环节据此行动 |
| Wiki 健康检查 | `wiki.js` 的 `wikiHealth` | 保留 Dream 会处理的几类：断链、待更正、来源变化。删「久未使用」一类 | 随归档提示一起删 |
| Dream 自动应用 | `dreamAutoApplySafe` 与 `selectSafeAutoApplyGroups` | **删** | 闭环里 Dream 的结果要经人审，自动应用绕开了这一步 |
| 小库整库内联注入 | `inlineSmallStore` | **删**，连同 `inject.js` 里的分支 | 默认关，是另一种注入方式，不在闭环里 |
| 子代理私有记忆 | `own` 模式与 `agentMemoryPresets`，分布在 11 个文件里 | **删**。保留 `off` 和 `shared` | 每轮 Dream 还要多读私有笔记，却没有回写路径 |
| 跨项目共享的用户笔记 | `user-layer.js` 233 行；`dream-agent.js`、`dream.js`、`dream-shadow.js` 里另有 23 行涉及共享层 | **选 A**：保留跨项目共享和手动编辑，Dream 对共享笔记只读。删掉「Dream 提议修改 → 审批 → 撤销」整条路径 | A 只删代码，不动数据。B 要迁移已有的全局笔记，还会丢掉对应 Claude Code 用户级记忆的功能 |
| 旧格式兼容 | `src` 里 75 处 legacy 代码；项目目录迁移占 25 处 | **最低版本定在 0.33.0**，项目目录迁移也删。只留一段检测：发现 0.33 以前的目录时，提示先装 0.34 打开一次项目再升级 | 0.33 刚加固过迁移，装过 0.33 或 0.34 的人目录已经迁好。没迁的人数据仍在磁盘上，按提示操作就能接上 |

## 三、配置：56 项收到 14 项

**保留的 14 项**

| 项 | 用途 |
|---|---|
| `enabled` | 整个插件开关 |
| `autoMemoryEnabled` | 对应 Claude Code 的同名开关 |
| `memoryRoot` | 存放位置 |
| `projectId` | 手动指定项目身份 |
| `recallMode` | 召回方式 |
| `recallWaitMs` | 开场等召回多久。0.33.0 公开写过可以设为 0，它是延迟和召回之间的取舍 |
| `recallProvider`、`recallModel` | 召回用的模型。自动抽取也改用这一对 |
| `autoExtract` | 自动抽取开关 |
| `userMemory` | 是否跨项目共享用户笔记 |
| `subagentMemory` | `off` 或 `shared` |
| `autoDreamEnabled` | 自动 Dream 开关 |
| `dreamAnalyzerProvider`、`dreamAnalyzerModel` | Dream 用的模型 |

**其余 42 项的去向**

- 删除功能，键随之删除：
  - `inlineSmallStore`、`dreamAutoApplySafe`、`agentMemoryPresets`、`archiveHintDays`、`dreamMaxFileChars`（死键）；
  - 脚手架开关。
- 固定行为，键删除：
  - `recallAfterToolFailure` 固定开：失败时召回是唯一能产生「验证有效 / 失败」记录的路径；
  - `autoRecallWholeStore` 固定开；
  - `secretScan` 固定为 `warn`；
  - `dreamAllowDelete` 固定开：删除提议同样要经人审，没必要再加一道开关。
- 合并：`autoExtractProvider`、`autoExtractModel` 并入 `recallProvider`、`recallModel`。
- 改成内部常量：
  - `dreamReasoningEffort`：按模型内置；
  - 召回上限、自动抽取的节奏与上限、索引上限；
  - Dream 节奏、锁超时、Wiki 上限、注入顺序、内容上限、规则上限；
  - 写入去重阈值、历史保留、`tools`、`dreamYieldToSubagents`。
- 只给评测用的 `evalMode`、`recallTimeoutMs` 移出配置。评测脚本改设一个环境变量 `CC_MEMORY_EVAL=1`，评测模式下内部放宽召回超时。12 个设置 `recallTimeoutMs` 的评测文件一起改。

**约束**

- 加一个测试：`DEFAULTS` 的键、`index.js` 设置结构的键、README 配置表的键三者完全相同。
- 老 profile 里已删的键：先确认宿主对未知键是忽略还是报错。如果报错，就在 `index.js` 的设置结构里接收这些旧键再丢弃。CHANGELOG 列出每个删掉的键及其替代。

## 四、信任说法统一

- 网页只显示服务端算好的 `effectiveTrust`，删掉 `web/model.js` 里 `trustOf` 的判断逻辑。
- 「已验证」只用于执行验证有效，也就是两个会话里照做后原检查通过，且没有反例。
- 引文账本显示为「有出处」或「你确认过」。
- 执行失败显示「执行有问题」，来源变化显示「来源变了」。
- 改动范围：
  - 代码：`web/model.js`、`memories-tab.js`、`ui.js`、`entry.js`、`trust.js`、两份 locale；
  - 测试：相应 4 个测试文件。

## 五、评测：直接删，不归档

**删除**
- `paired-baseline/`（19 个文件）、`automationbench/`
- 报告：`PILOT-REPORT.md`、`RELIABILITY-REPORT-2026-11-08.md`、`DSH-0.22.1-FIELD.md`、`REAL-WORKSPACE-OBSERVATIONS-2026-11-09.md`、`RECALL-0.21.0.md`、`RECALL-0.22.0.md`
- `reliability-0.11.1-source-hashes.json`、`dream-tasks-0250.jpg`、`recall-selector.mjs`、`recall-passages.mjs`
- `opt-baseline/` 中的 `ablate.mjs` 和 10 个历史结果文件（`baseline-v*`、`after-p0-p1.*`、`paired-v2.*`）。`run.mjs`、`cases.mjs`、`score.mjs`、`guardrails.mjs` 留着，`test/recall-baseline.test.mjs` 在用。

**保留**
- 冻结回归：`run.mjs`、`scenarios.*.json`、`freeze.mjs`、`validate.mjs` 和它们的辅助脚本、`rubrics/`
- `retrieval/`、`host-auto/`、`mt-moon/`、`longmemeval/`、`wiki-benefit/`
- `RESULTS-2026-12.md`：唯一的结果汇总
- `traps/`、`traps-v2/`：你要求留在仓库里，原地不动，在 `eval/README.md` 里注明不再维护

**未提交的文件**
- `wiki-benefit/REPORT.md`、`results.json`：与已提交的脚本一起提交。它们就是那套脚本的结果。
- `game-memory/`、`real-tasks/`，以及 `docs/article-*`、`promo/`、`sync-test/`：不在收敛范围内，不提交，也不删。它们没进过 git，删了就找不回来。

**链接**：`docs/manual.zh.md` 和 CHANGELOG 里指向已删报告的链接，改成 `2c2d409` 上的 GitHub 永久链接。

**目标**：`eval/` 下已提交的文件从 104 个降到 60 个以内。

## 六、测试：按约定重写，允许变少

- **现状**：125 个文件、30,825 行，其中 81 个以某次审计、修复、日期或版本命名。
- **目标**：40 个文件以内。按 6 个模块组织，另加一个评测工具自检：
  - 存储与状态
  - 写入与抽取
  - 召回
  - 执行结果与信任
  - Dream 与 Wiki
  - 面板与接口
- 每个文件开头列出它守护的约定。
- **重写，不是搬运**
  - 被删功能的测试，在前面删功能的那一步就一起删掉。
  - 重复的用例合并。
  - 断言文档措辞、CHANGELOG 内容、代码注释的测试删掉，只留一个发布一致性测试：版本号在 `package.json`、冻结清单、`ARCHITECTURE.md` 之间一致。比如 `fix-2026-12-05-docs-rules` 里锁 README 和 ARCHITECTURE 文字的那几条，就属于要删的。
- **防漏测**
  - 动手前，用 `node --test --experimental-test-coverage` 记下 `src` 的行覆盖率。
  - 重写后最多下降 1 个百分点。
  - 每一批都跑 `npm test` 和 `npm run verify`。

## 七、分支与发布

**本地操作，直接做**
- 本地 `main`（开源前的历史，v0.5 到 v0.10.14，从未合并）改名为 `archive/pre-public`。
- 从 `origin/main` 新建 `main`，快进合入 `feat/wiki-0.28`（领先 2 个提交，就是 0.34.0）。
- 删掉已合并的本地分支：`codex/github-main`、`feat/memory-workflow-simplification`、`feat/wiki-0.28`。
- 保留 `archive/0.11.1`。
- 不碰 `codex/memory-dream` 和 2 个 Codex 工作树：里面有未提交的改动，删了无法恢复。

**确认一（开始时，一次问完）**
- 推送 `main`；
- 把 0.34.0 发到 npm；
- 删远程分支 `feat/memory-workflow-simplification`；
- 删远程分支 `docs/npm-install`，删之前先在本地打标签 `archive/docs-npm-install` 留底；
- 把 `cc-memory-eval` profile 改为指向本仓库，再删掉旁边那个停在 0.12.0 的检出 `../dsh-cc-dream-memory`。

**确认二（结束时）**：把 0.35.0 发到 npm，推送 `main`。

以后只从 `main` 发版。

## 八、收敛期规则

- 不加配置项，不加功能。
- 每一项单独提交；`npm test` 和 `npm run verify` 都通过后再做下一项。
- 已提交的内容直接删，不留注释掉的代码，也不建归档目录。
- 本地可撤回的操作直接做。对外操作只在第七节的两个确认点问。
- 用户能感知的改动合成 0.35.0 一次发出，中间不发版。CHANGELOG 列出每个删掉的配置项、命令和功能，以及替代办法。

## 九、完成标准

- 配置正好 14 项。`DEFAULTS`、设置结构、README 配置表三处一致，有测试守着。没有只给评测用的配置项。
- 信任状态只在服务端算，网页里没有判断逻辑。「已验证」只出现在执行验证有效的笔记上。
- 以下名字在 `src`、`web`、`index.js` 里搜不到：
  - `inlineSmallStore`、`dreamAutoApplySafe`、`agentMemoryPresets`、`archiveHintDays`、`SCAFFOLD_REGISTRY`；
  - `registerMemoryProjection`、`ccMemoryActivity`、`recordDismissal`；
  - 会话开关的 `use`、Dream 对共享笔记的修改路径、0.33 以前的格式读取。
- 代码量：`src` 加 `web` 相对 `2c2d409` 净删不少于 2,000 行，降到 31,500 行以内。
- `metrics.js` 不超过 150 行，`commands.js` 不超过 600 行，`projection.js` 和 `scaffolds.js` 不存在。
- 测试：
  - 不超过 40 个文件，补丁式命名为 0；
  - `src` 行覆盖率比重写前最多低 1 个百分点；
  - 除发布一致性测试外，没有断言文档措辞的测试。
- 评测：已提交的文件不超过 60 个。根目录只有冻结回归和在用的几套，再加原地保留的 `traps/`、`traps-v2/`。
- 分支：
  - 本地只剩 `main`、`archive/*` 和 Codex 的分支；
  - 远程只剩 `main` 和标签。
- README 用 5 步讲清闭环。npm 上是 0.35.0。

## 十、顺序

1. 分支与发布线。在「确认一」那里问一次，然后在 `main` 上继续。
2. 配置 56 项收到 14 项，连同删掉的功能一起做：`own` 模式、`inlineSmallStore`、Dream 自动应用、Dream 修改共享笔记、脚手架开关。
3. 信任说法统一。
4. 支撑部件瘦身：会话投影、用量统计、斜杠命令、会话开关、归档提示。
5. 旧格式最低版本定在 0.33.0。
6. 评测删除。
7. 测试重写。功能相关的测试在第 2 到 5 步已随功能删掉，这一步只处理剩下的。
8. 发 0.35.0，即「确认二」。
