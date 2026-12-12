# dsh-cc-dream-memory 架构与 DSH 集成手册

- 版本 **0.36.0**（2026-12-12）
- 定位：DSH 插件，**实验性、可审计**的 **auto memory（自写记忆）**、**执行期召回**、**带来源 Wiki** 与 **Dream（后台整理）**；受 Claude Code 启发，不是复刻，也不声称达到或超过官方能力。
- 数据目录：`~/.dsh/cc-memory`（独立于插件安装位置，升级/卸载不丢数据）。
- 磁盘格式：只读当前版本写下的格式，没有任何迁移或兼容读取。读不懂的文件一律按同一条规则处理：忽略或重建，不迁移、不崩溃（例如版本不符的工具历史索引会被重建）。

---

## 1. 架构总览

Memory 记录事实和出处。Wiki 把事实组织成任务经验，按分支保留适用条件。Dream 从历史中提炼候选经验，保留反例和未确定的原因。宿主检查来源、版本、权限和写入完整性。模型结合当前任务判断哪些经验适用、还缺什么证据、下一步做什么。

```
┌────────────────────────────── DSH Host (Cordis) ──────────────────────────────┐
│  tools  registry     systemPrompt  registry     commands  registry            │
│      ▲                    ▲                          ▲                        │
│      │ ctx.tools.register │ agent.ctx.systemPrompt   │ ctx.commands.register  │
│      │                    │ .context({text})         │                        │
│  ┌───┴────────────────────┴──────────────────────────┴────────────────────┐   │
│  │                     dsh-cc-dream-memory (Host half)                           │   │
│  │  index.js  apply(ctx, rawConfig)                                        │   │
│  │   ├─ config.js      row config 校验/clamp/冻结                          │   │
│  │   ├─ runtime.js     MemoryRuntime：项目上下文缓存 / overrides / rules /  │   │
│  │   │                 dream 入口 / 注入失效广播                            │   │
│  │   ├─ store.js       MemoryStore：MEMORY.md 索引 + topic 文件、原子写、    │   │
│  │   │                 预算、unicode slug、trash、audit/reconcile           │   │
│  │   ├─ state.js       ProjectState：dream 节奏/会话/提案/lastPlan           │   │
│  │   ├─ inject.js      会话级冻结注入（systemPrompt.context）                │   │
│  │   ├─ tools.js       4 个 memory_* 工具                                  │   │
│  │   ├─ commands.js    /memory、/remember 命令族                           │   │
│  │   ├─ scheduler.js   session/event(turn/end) → auto dream 闸门            │   │
│  │   ├─ dream.js       DreamEngine：shadow 切换/丢弃/undo 与切换记录         │   │
│  │   ├─ dream-*.js     转写 / 收集 / 单元分析 / 宿主校验 / 逐条合并/运行记录 │   │
│  │   ├─ recall.js      按用户消息附加相关记忆（agent/pre-step）              │   │
│  │   ├─ rules.js      可编辑注入规则（project/global/default 优先级）        │   │
│  │   ├─ http.js       静默 HTTP API（/api/cc-memory/* + token）             │   │
│  │   ├─ paths.js      项目身份（git root→slug）与全部路径                    │   │
│  │   └─ meta.js       VERSION / DATA_SCHEMA / health                       │   │
│  └───┬────────────────────────────────────────────────────────────────────┘   │
│      │ ctx.inject([webServer]) → 注册 /api/cc-memory 前缀                 │
│      ▼                                                                         │
│  ┌────────────────────────────── DSH Web UI ───────────────────────────────┐  │
│  │  client.js (browser half, window.__ModuleLoader__)                      │  │
│  │   ├─ conversation.view         id=cc-memory          「记忆」页          │  │
│  │   ├─ conversation.composer.dock id=cc-memory-status  可点击状态 chip     │  │
│  │   ├─ conversation.chat.node    key=cc-memory-recall  召回附带行          │  │
│  │   ├─ tool.call.toolview        key=memory_*          4 个专用工具卡      │  │
│  │   └─ settings.plugins.tab      id=cc-memory-global   全局设置页          │  │
│  │  fetch → GET/POST /api/cc-memory/* + BroadcastChannel 跨窗口实时同步     │  │
│  └─────────────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────────────────┘
                    │ 只读/读写
                    ▼
      ~/.dsh/cc-memory/projects/<project-slug>/
        memory/MEMORY.md + topic .md     ← 模型可见的注入与工具读写面
        .state.json / .dream-log.md / .dreams/ / .pending/ / .trash/
```

**一句话数据流**：模型每次请求看到一份「规则 + MEMORY.md 索引」的尾部提示，用户消息明显相关时再附上那几条记忆；它通过 `memory_*` 工具读写 Markdown 记忆；turn 结束时调度 dreaming 在后台合并/纠错；人通过 `/memory` 命令或 Web「记忆」页查看、开关、编辑规则、审阅Dream结果。

---

## 2. 模块地图（Host 侧）

| 文件 | 职责 | 关键导出 |
|---|---|---|
| `index.js` | 插件入口：可选导出 Schemastery `Config`（含 `.volatile()` 动态开关）、`resolveConfig` → `MemoryRuntime` → `mount()` 各能力；整体 try/catch；统一清理 | `apply`, `Config`, `inject=['tools','systemPrompt']` |
| `src/config.js` | profile 的 14 个设置（`DEFAULTS`）与内部调节值（`TUNING`）：校验、默认值、clamp、冻结，解包 Schemastery `.volatile()` 包装器；`CC_MEMORY_EVAL` 打开评测模式 | `DEFAULTS`, `TUNING`, `resolveConfig(raw, { env, tuning })` |
| `src/runtime.js` | 项目上下文（按 **projectRoot** 缓存）、live `.volatile()` 同步 + `configEditor` 单源写回（自动清理已同步的 `.plugin-state.json` 键）、rules 读写、持久化召回暴露反馈、dream 入口、含全局 `all:true` 的注入失效广播 | `MemoryRuntime` |
| `src/store.js` + `src/store-search.js` | 记忆文件 CRUD、索引维护、预算截断、unicode 文件名、冲突后缀、软删除、索引一致性；`store-search.js` 独立负责分词、相关性打分与片段提取 | `MemoryStore`, `searchTokens`, `scoreSearchEntry`, `buildSearchSnippets` |
| `src/state.js` | 项目状态 JSON：dream 节奏、独立 `dreamPending` 提案队列、水位线、`recallOutcomes` 执行结果账本、`recallExposures` 跨重启暴露记录、`extractSeqs` 游标与会话标志 | `ProjectState` |
| `src/recall-events.js` | 根据会话事件、已送达的笔记和命令结果判断本轮实际采用了哪些步骤，检查纠正能否唯一定位笔记 | `collectTurnOutcomes`, `recalledEvidence` |
| `src/recall-ledger.js` | 合并同一轮的召回记录，去重、限制保留数量，按版本记录执行结果和 Dream 复查进度 | `mergeRecallExposures`, `applyRecallOutcomes`, `reviewRecallOutcomes` |
| `src/recall-outcomes.js` | 按会话授权、版本和环境解释已有证据，供召回、直接读取、状态面板及 Dream 使用 | `visibleFeedback`, `evaluateRecallUse`, `verifiedEnvironments` |
| `src/inject.js` | 每 agent 注册 `systemPrompt.context`、原生 `agent.ctx.tools.restrict({ deny: MEMORY_TOOL_NAMES })` 隐藏禁用/隔离/受限子代理工具；监听全局 `config/rules` 失效并刷新所有活跃会话 | `registerInjection`, `buildInjectionText`, `MEMORY_TOOL_NAMES`, `CONTEXT_NAME` |
| `src/trust.js` | 唯一决定笔记可信状态的优先级状态机（`stale > disputed > source-drifted > verified > confirmed > cited > changed > unverified`；`verified` 只来自执行验证，引文台账只产生 `confirmed`/`cited`），面板只显示它的结果（`effectiveTrust`），不自行推导 | `resolveEffectiveTrust` |
| `src/dream-coverage.js` | 纯物理内核：跨会话工具结果盘点、Dream 覆盖度缺口统计 | `collectToolObservations`, `toolCoverageGaps` |
| `src/action-checks.js` | 行动时检查：`tools/post-execute` 读写锚点附注与命令退出状态回写；`tools/pre-execute` 只拒绝用户写下/确认的项目内 `not_env`/`avoid` 规则（一次，原样重发放行，每会话最多 3 次） | `registerActionChecks`, `exitStatusOf` |
| `src/write-review.js` | 正文合成：`## History` 的 `- Superseded:` 行、按章节切分；不再判断写入该不该审 | `memoryHash`, `splitMemoryBody`, `composeCorrection` |
| `src/policy.js` | 写入策略：重复/相反停止写入，其余 advisory | `evaluateWrite`, `loadPolicyEntries` |
| `src/tools.js` | 4 个 `memory_*` 工具（JSON Schema + output.render）；关闭态门控 | `registerTools` |
| `src/commands.js` | `/memory`（`status`/`dream run|status|resume|cancel`/`undo`/`session`/`import`/`export`）与 `/remember`；纯函数解析器 | `registerCommands`, `parseCommandLine`, `parseRememberInput` |
| `src/scheduler.js` | 监听 `session/event` 的 `turn/end`；auto dream 闸门（含退避）；auto-extract（写互斥 + 每 N 轮 + 5-turn 工具循环）；跳过 subagent 会话 | `registerScheduler` |
| `src/dream.js` | 人工收尾：把 shadow 副本切换进记忆（整目录备份 + 逐文件哈希）或丢弃，并从切换记录 undo；模型运行在 `dream-agent.js` | `DreamEngine`, `listSwitches` |
| `src/dream-session-text.js` | 会话事件 → 带来源标签的转写：默认只保留用户消息、每条用户消息前的那一条助手回复、失败的工具调用及报错（自动抽取用这个视图）；Dream 的读取视图（`{work:true}`）另保留每次工具调用（名称加截断到 400 字符的参数）、每条工具结果（头 400 加尾 400 字符，尾部的 `[stderr]`、`[exit code: N]`、超时与截断标记保留）和全部助手消息（各截断到 1500 字符）；`countFailedToolResults` 数出报错或退出码非 0 的结果；过滤宿主注入、识别 `[user-pasted]`、日期标记、转义伪造的标签行。`renderTranscriptPage` 把它分页成带 `seq` 的文本（脱敏），供 `dream_read_session`；`chunkTranscript` 供自动抽取按字符切块 | `buildSessionTranscript`, `renderTranscriptPage`, `chunkTranscript`, `messageOf` |
| `src/dream-run.js` | 运行目录与单元记录：`runId`、`.dreams/<runId>/manifest.json`、状态/取消/续跑所需字段 | `newRunId`, `writeRunManifest`, `readRunManifest`, `summarizeRun` |
| `src/dream-agent.js` | 每轮复用一个 `standard` 宿主子智能体。prompt 给出目的说明、当前索引与笔记清单、宿主按已有信号（被纠正、被召回页标“不相关”、来源失效、久未读取）列出的可疑笔记，以及候选会话（最近未整理的会话加可疑笔记的 `source_session`，总数不超过 `dreamMaxSessions`；每行含标题（宿主标题快照，没有时用首条用户消息预览）、日期、事件数、字数与失败的工具结果数）。目的说明按价值排序：跨会话的教训（规则、条件与例外、如何验证、陷阱；工具结果是观察，助手说“已修好”只是声明）、让笔记与实际发生的事一致、保持索引小而高信号。子智能体用 `dream_read_session` 自行决定读什么；宿主能搜索时还有 `dream_search_sessions`、`dream_search_events`、`dream_read_event`（见 `src/dream-search.js`），搜索范围是本项目允许的会话，其中读过的事件可被引用但不计入已整理，用 `dream_submit` 提交带引用的改动。宿主只核对引用的存在与角色，引用不成立时整次提交退回，不做语义比对。会话读到末尾或列入 `skipped_sessions` 才算已整理。每次提交都保存草稿和检查点；整轮生成 diff 供人工审阅，`coverage()` 提供工作区对话的整理状态。 | `DreamAgent` |
| `src/wiki.js` | **Wiki 层（只有 Dream 写）**：页面是扁平文件 `wiki_<slug>.md`、frontmatter `type: wiki`（`store.js` 的 `WIKI_TYPE`/`isWikiFile`；文件名决定类型），所以影子副本、diff、部分切换、撤销、回收站、导出都按普通文件工作。页面用 `[[文件名]]`（可不带 `.md`；`[[x]]` 也可指 `wiki_x.md`）链接页面与笔记；来源是 Dream 每个改动的引用，不要求页内 `^[…]` 标记。宿主只守硬边界并把结果回报给模型：`wikiBatchProblems` 在一次 `dream_submit` 应用前检查新页面文本里的链接在整批应用后都能解析、被删文件没有页面还在链接（整批退回并列出）；`wikiSizeProblem` 在写入时检查单页上限 `wikiPageMaxChars`，只有配置了 `wikiTotalMaxChars` 才检查总量（缩小页面总是允许）；每次提交的回复和 prompt 带 `wikiUsageLine`（页数、wiki 字数、笔记字数、单页上限）；`wikiLinkGraph`/`wikiHealth`/`wikiSuspects`/`wikiOverview` 算出链接图和 orphan/unverified/stale 信号，供状态接口的 `wiki` 对象和 Dream 提示的“Suspect wiki pages”（最多 8 页）使用；`checkCitation` 拒绝引用 wiki 页面和 `wiki_index.md`；Dream 应用页面改动时由宿主写 `verified`（UTC 日期）与 `cited`（有效引用来源，新的在前，去重，最多 20 条）；待审记录 `dreamPending[i].wiki = {pages:[前,后], chars:[前,后]}` 供面板显示。主会话、auto-extract、子智能体只读：`saveEntry`/`updateEntry`/`renameEntry`、面板 `writeFile`/`mergeFiles` 都以 `WIKI_READONLY`/`wiki-readonly` 拒绝，`memory_update` 在最前面拒绝（含 delete）。索引：wiki 行由宿主统一生成（`_syncWikiIndexFile`/`_syncWiki`，在页面写入、删除和 `reconcileIndex` 时运行）：`MEMORY.md` 最多列 `WIKI_INDEX_PAGES`=10 个页面（`hub: true` 优先，再按读取+召回），然后一行指向 `wiki_index.md`；`wiki_index.md` 按 `category` 分组列出全部当前页面，没有页面时删除，不进 `listEntries`、召回、状态 `entries` 和导出，导入时跳过；被页面吸收（`moved_to`）的笔记自然从索引消失；行格式仍是 `- [标题](wiki_x.md) — 简介`，因为 `mergeIndexText`/审计/对账都按这个形式解析 | `wikiLinks`, `resolveWikiLink`, `wikiUsage`, `wikiSizeProblem`, `wikiBatchProblems` |
| `src/dream-search.js` | 对 `ctx.sessionQuery` 的薄封装：搜索跨会话（`searchSessions`/`searchEvents`）与读取事件窗口（`readEvent`）。结果只含项目允许的会话（`projectSessions` 的同项目、非委托、非 git 忽略目录，且未 `learn off`），宿主注入的事件不出现，片段含凭据则替换；没有搜索后端时 `searchAvailable` 为假，三个工具不挂载。另含 `sessionTitles`（读取宿主标题快照） | `createDreamSearch`, `searchAvailable`, `sessionTitles` |
| `src/dream-subagent.js` | 启动/等待 Dream 子智能体；子智能体的四个工具（`dream_read_session`、`dream_list_notes`、`dream_read_note`、`dream_submit`），宿主能搜索时再加三个（`dream_search_sessions`、`dream_search_events`、`dream_read_event`）；跟踪用户子智能体（让路选项） | `runDreamChild`, `SubagentTracker`, `dreamWorkerTools` |
| `src/dream-evidence.js` | `normalizeForMatch`（忽略大小写/空白/标点的引用匹配）、正文行级增删对比、每个改动页的来源记录（有已核对引用即 `citation`，否则 `missing` 需人工确认） | `normalizeForMatch`, `bodyLineChanges`, `citationProofs` |
| `src/citation.js` | **唯一的出处核验**：引用的原话是否存在于该会话的非宿主注入事件（或笔记当前正文），并记下说话人（`user` / `user-pasted` / `assistant` / `tool-call` / `tool-result`；只有工具结果是观察，工具调用是智能体自己的动作。本插件自己的 `memory_*` 工具的调用与结果不可引用，以免把笔记洗成证据）。Dream 的 `dream_submit` 与主会话 `memory_save`/`memory_update`（含自动抽取）共用同一函数；主会话只给 `{quote, seq?}`，会话固定为调用者自己的会话。只核存在与说话人，不判断笔记是否由引文推出。工具调用事件的文本是其参数。Dream 中，被提供的会话按冻结的事件核对，本项目其他允许的会话只核对 `dream_read_event` 已展示的事件。 | `checkCitation`, `checkCitations`, `checkSessionCitations` |
| `src/recall.js` | 默认 `agent` 按需查阅，`off` 沿用原索引。兼容模式 `model` 启用自动召回。开场按用户输入召回，同一轮遇到新工具失败时最多补一次，且只附一条适用的记忆。按会话去重，选择器出错时可用明确标识兜底 | `selectRecallByModel`, `recallManifest`, `buildRecallText`, `attachRecall`, `RECALL_SOURCE_KIND` |
| `src/tool-evidence.js` | 由 DSH 原始会话重建的项目级工具证据索引；按事件时间、命令和环境检索，送达前回读来源。询问历史提议是否决定或验证时可回查近期用户原话 | `indexToolEvidence`, `lookupToolEvidence` |
| `src/auto-extract.js` | 官方式自动抽取：turn/end 后只读上次游标之后的转写，在进程内跑 5-turn 工具循环（`memory_read/search/save/update`），主 agent 本 turn 已写记忆则跳过；写入直接走 `memory_save` 门，不创建 live Agent | `runAutoExtract` |
| `src/tool-loop.js` | 进程内工具循环：`llm.stream` + `tools` + `tool-call`/tool 消息；不建 session/Agent | `runToolLoop` |
| `src/rules.js` | 注入规则文件读取（project > global > default）、保存/清除、8000 字符上限；`MEMORY_SELECTION` 是主会话、自动抽取与 Dream 共用的唯一记录标准：记录未来会话无法从仓库、其历史或指令文件中恢复的内容；事实在仓库文件里时，记录它为什么重要，并用笔记的 `sources`（路径或 路径#符号）指向文件，而不是抄下取值 | `DEFAULT_RULES`, `MEMORY_SELECTION`, `loadRules`, `saveRulesFile` |
| `src/http.js` | 静默 HTTP API：token 鉴权/持久化、loopback+Origin 校验、状态/文件/规则/Dream/备份/恢复端点、plugin-disabled 门控 | `registerHttpApi`, `createHttpHandler`, `API_PREFIX` |
| `src/paths.js` | 项目根探测（向上找 `.git` 30 层）、slug（镜像 `~/.dsh/sessions` 命名）、全部路径 | `buildPaths`, `projectSlug`, `resolveProjectRoot` |
| `src/meta.js` | 版本（读 package.json）、`DATA_SCHEMA`、健康检查 | `VERSION`, `DATA_SCHEMA`, `buildHealth` |
| `src/frontmatter.js` | 无第三方 YAML 的 frontmatter 解析/序列化（v7 支持可选 provenance 字段） | `parseFrontmatter`, `stringifyFrontmatter` |
| `src/status.js` | **共用服务层**：HTTP 与 commands 的唯一状态来源；status/file/rules/toggle/dream/delete/backups/trash/restore/merge/import/export | `createStatusService` |
| `src/secrets.js` | **v7 机密扫描**：8 类规则 + 高熵 base64；warn/deny/off | `scanSecrets`, `secretScanMode`, `secretWarnings` |
| `src/metrics.js` | 每条笔记的使用计数：`.metrics.json` 只存 `entries[file] = {reads, recalls, lastRecallAt}`，供索引排序（注入、`store.js`）与 Dream 焦点排序使用；跨进程合并，锁用 `lock.js` | `readMetrics`, `recordRead`, `recordRecall` |
| `src/policy.js` | **写入信号**：名称/简介相似度（`similarEntries`，不读正文），模型工具只在回执里报告近似重复，不拦写入；`/remember` 用 `evaluateWrite`（读正文、同主题极性冲突）对人仍会停下；`tokenize` 是召回、`dream_list_notes` 和 `memory_search` 共用的分词（拉丁词 + 汉字/假名/韩文 bigram） | `textSimilarity`, `similarEntries`, `evaluateWrite`, `tokenize` |
| `src/pending-writes.js` | **已删除（v24）**：模型写入直接落盘，没有待审队列（与 Claude Code auto memory 一致） | — |
| `src/identity.js` | **v9 项目身份**：config.projectId > workspace 标记 > git root > workspace | `resolveIdentity` |
| `src/readiness.js` | 自动 Dream 的准入与阻塞原因，供调度器和执行器共用 | `dreamReadiness` |
| `src/lock.js` | **v10 跨进程写锁**：`withFileLock`/`readLock`（wx + pid/ts、TTL 接管、失败降级）；`serialized` 是进程内按文件排队 | `withFileLock`, `readLock`, `serialized` |
| `src/log.js` | 全插件唯一的告警输出 | `warn` |
| `src/import-export.js` | **v10 Claude Code 互通**：导入 CC memory 目录、导出同款 layout + `.claude/rules` | `importClaudeMemory`, `exportClaudeMemory` |

### 关键内部关系

- **MemoryRuntime 是唯一的“项目事实源”**：所有模块都通过 `runtime.forAgent(agent)` / `runtime.forSessionId(id)` 拿 `ProjectContext = {workspaceDir, paths, store, state, agent, sessionId}`，保证 store/state/路径一致。
- **项目身份按 projectRoot 归一**：runtime 先 `buildPaths()` 解析出 git 根，再用它作为缓存键；`repo/` 与 `repo/pkg` 拿到**同一个** store/state 实例（避免并发写同一索引）。
- **`runtime.config` 是 getter**：返回「行配置 + 运行时 overrides」（冻结对象）。因此 `/memory plugin off`、UI 开关无需重载插件即可生效。
- **store 的写路径全部串行 + 原子**（临时文件 + rename + Windows 瞬时 EPERM 重试）；读路径只走白名单文件名与路径包含校验。
- **dream 的模型调用只发生在宿主子智能体里**（`src/dream-subagent.js`，`ctx.subagents.startActivation`），插件内没有 Dream 模型循环；工具/命令/UI 不会直接调模型。

---

## 3. 数据模型与磁盘布局

```
$DSH_HOME/cc-memory/                      # 默认 ~/.dsh/cc-memory（config.memoryRoot 可改）
├── .plugin-state.json                    # 运行时开关覆盖（enabled/autoMemoryEnabled/autoDreamEnabled）
├── .api-token                            # 静默 API token（0600，跨重载稳定）
├── memory-rules.md                       # 可选：全局注入规则覆盖
└── projects/<project-dir>/               # 目录名形如 --C-Users-me-repo-1a2b3c4d--（可读 slug + 规范化根路径的 8 位哈希，见 4.4）
    ├── memory/                           # ★ 只有人类可读的记忆文件
    │   ├── MEMORY.md                     # 索引：一行一条 `- [name](file) — description`
    │   ├── user_user_language.md         # topic 文件：frontmatter + 正文
    │   └── ...
    ├── memory-rules.md                   # 可选：项目级注入规则覆盖
    ├── .memory-rules.log                 # rules 变更审计（scope/source/bytes/sha256）
    ├── .state.json                       # Dream 节奏、待审队列和成本摘要（不再含会话开关）
    ├── .session-flags.json               # 会话开关 learn/isolate（独立文件、独立锁，见第 16 节）
    ├── .metrics.json                     # 笔记使用计数（reads/recalls，跨进程合并）
    ├── .dream-log.md                     # 每次 dream 的 changelog（追加）
    ├── .consolidate-lock                 # Dream 与自动抽取写入共享的跨进程锁
    ├── .dreams/<ts>/                     # 切换前的完整备份 + meta.json（撤销用；切换后只留最近 30 份，运行目录同样最多 30 个）
    ├── .dreams/<runId>/shadow/           # 本轮隔离工作副本
    ├── .dreams/<runId>/pending/          # 待审的改动文件和索引行
    └── .trash/<ts>/                      # 软删除（含 .reason.txt）与回滚移出的文件；每次移入时删除 30 天前的批次
```

### topic 文件格式

```markdown
---
name: user_language
description: 用户以中文沟通，希望中文回复
type: user            # user | feedback | project | reference
modified: 2026-11-07T04:10:57.058Z
# v7 provenance（可选）：
created: 2026-11-07T04:10:57.058Z
source_session: session-…            # 写入它的会话 id
via: tool:memory_save                # tool:<name> | command:/remember | dream
# 页面状态（可选，缺省即 current）：status: superseded | retired | historical；valid_from、superseded_by
---

正文（Markdown，按需 memory_read 读取）
```

- 文件名：`<type>_<slug(name)>.md`；slug 保留 `\p{L}\p{N}`（中文不塌缩），不同 name 撞同一 slug 时追加 `-<sha1前6位>`。
- 索引预算：注入时只取 **前 200 行 / 前 25600 字节**（先到者），超出部分不注入；超限时注入 `<budget-notice>`；达到 80% 时提前提醒。
- 类型语义：`user` 用户画像/偏好 · `feedback` 纠正与确认做法 · `project` 代码/git 推不出的进行中决策 · `reference` 外部信息在哪找。

### state.json 字段

```json
{
  "version": 1,
  "lastDreamAt": 0, "lastDreamAttemptAt": 0, "lastScanAt": 0,
  "lastDreamSessions": 0, "lastDreamOps": 0, "lastDreamFiles": 0,
  "lastDreamSummary": "", "lastDreamMode": "", "lastError": "",
  "sessionsSince": [{ "id": "session-…", "at": 1794… }],
  "dreamProcessedSessions": [{ "id": "session-…", "at": 1794…, "seq": 412, "partial": true }],
  "counters": { "dreams": 0, "skipped": 0, "failures": 0 },
  "dreamPending": [{ "dir": "…/.dreams/<runId>/pending", "createdAt": 1794…,
                     "runId": "…", "summary": "…",
                     "counts": { "added": 0, "changed": 1, "removed": 0 },
                     "files": [{ "file": "user_role.md", "action": "changed" }] }],
  "consecutiveFailures": 0
}
```

`dreamPending` 保存所有待审批次。一个批次的最后一组处理后才会从队列移除。

`dreamProcessedSessions` 是水位线：`seq` 是已读到的最后一个事件，`partial` 表示还没读完。只有计划应用成功才写入。

损坏/未知字段：回退默认、忽略未知；`DATA_SCHEMA = 1` 与插件版本解耦。

### Dream 提案队列和切换元数据

Dream 在每轮独立的工作副本中生成改动。完成后只保留改动文件与相关索引行，在 `.state.json` 的 `dreamPending` 记录待审队列。Wiki 和同轮更新的引用笔记、迁移来源和承接笔记等关联文件按连通关系合成一个审阅单位。

```json
// dreamPending 数组中的一轮
{ "dir": "…/.dreams/<runId>/pending", "createdAt": 1794…, "runId": "<runId>", "summary": "一句话",
  "counts": { "added": 0, "changed": 1, "removed": 0 },
  "files": [{ "file": "user_role.md", "action": "changed" }],
  "groups": [{ "id": "<runId>~1", "files": ["user_role.md"], "dependencies": [] }],
  "base": { "user_role.md": "<hash>" },
  "sessions": ["session-…"] }
```

待审时可以继续运行 Dream。新运行会看到待审目标和摘要，并去掉完全相同的提案。相同文件的不同提案显示为备选。采纳在项目锁和写事务内复核本组文件以及引用依赖的基线哈希，随后备份并写入恢复记录，再应用改动和合并索引。结算回执与提案状态一起写入；重启时回执决定保留已完成的改动或恢复未完成的采纳。基线变动时该组留在队列，其余提案可继续审阅。已有的 `.dreams/shadow/` 草稿按一组旧提案保留。

```json
// .dreams/<ts>/meta.json
{ "kind": "dream-switch", "stamp": "…", "ts": "…", "appliedAt": 1794…,
  "runId": "…", "summary": "…", "sessions": ["session-…"],
  "counts": { "added": 0, "changed": 1, "removed": 0 },
  "files": ["user_role.md"], "rewritten": ["user_role.md"], "created": [], "removed": [],
  "operations": [{ "file": "user_role.md", "action": "changed", "hashAfter": "sha256:…" }],
  "hashes": { "user_role.md": "sha256:…" }, "backupDir": "…/.dreams/<ts>/memory" }
```

`listSwitches(paths)` 统一读取历史和撤销所用的 `dream-switch` 元数据。撤销还原 `rewritten`，把 `created` 移入回收站；文件切换后的哈希发生变化则整次返回 `conflict`。只有旧格式批次时返回 `no-undoable-batch`。

副本侧的操作仍然只有三种：`write`（`writeRawEntry`）、`delete`（仅在 `dreamAllowDelete` 时 `trashEntry`）、`index`（`writeIndex`），末尾统一 `refreshIndex()`。

---

## 4. Host 生命周期（Cordis / DSH 集成机制）

### 4.1 安装形态

插件是一个 **DSH bundle**：

```jsonc
// package.json
{
  "name": "dsh-cc-dream-memory",
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },     // Host 行
    "client": { "platform": "web", "immediately": true,
                "inject": ["@deepseek-ai/dsh-client-ui-conversation",
                           "@deepseek-ai/dsh-client-locale",
                           "@deepseek-ai/dsh-api-remotes"] }
  }
}
```

```yaml
# cordis.patch.yml
- insert:
    - id: cc-dream-memory
      name: dsh-cc-dream-memory
      config:
        autoDreamEnabled: false
```

安装后：profile `package.json` 的 `dsh.profile.bundles` 追加 `dsh-cc-dream-memory`，`node_modules` 软链到插件目录（本地 bundle 安装）。插件随 Host 启动自动加载。

### 4.2 加载与依赖

- `export const inject = ['tools', 'systemPrompt']`：**只有这两个是硬依赖**。
- `commands`、`agents`、`workingDirectory` 是可选宿主能力。`webServer` 就绪时由 `ctx.inject` 挂载 HTTP 路由。
- `export function apply(ctx, rawConfig)`：整体 try/catch；每个能力单独 `mount()`，单点失败只 warn，不影响其它能力，也不向 Host 抛错。
- `createMemoryPlugin(ctx, rawConfig)`：同一套构建逻辑，额外返回**可等待的** `dispose()`（内部 `runtime.drain()` 等待后台写入）；测试与工具用它做确定性卸载，`apply()` 只是包一层 `ctx.effect`。
- 清理：所有注册返回 disposer，收集后挂在 `ctx.effect(() => () => cleanup())`，reload/卸载零残留。

### 4.3 在 DSH 里注册的扩展点

| DSH 扩展点 | 本插件用法 | 语义 |
|---|---|---|
| `ctx.tools.register(def)` | 4 个 `memory_*` 工具 | 模型可调用的记忆读写/Dream |
| `agent.ctx.systemPrompt.context({name:'cc-memory', order:850, required:false, text})` | 每个 agent 注册动态 runtime context | **DSH 会把该文本作为一条尾部 user 消息追加到请求**（`agent-loop`: `messages:[...claimed, context]`），文本不变时不会重复追加 |
| `ctx.on('agent/created')` | serial 事件，`await` 构建首版注入 | 保证**第一轮请求**就带上索引 |
| `ctx.on('agent/disposed')` | 清缓存 | 生命周期干净 |
| `agentCtx.on('agent/pre-step')` | 自动召回：用户消息相关时追加一条 `source.kind='plugin:cc-memory-recall'` 的消息 | 独立消息，不改 runtime context 快照（改快照会触发整份重发） |
| `ctx.on('session/event')` | `turn/end` → auto dream 检查；`compaction/*` → 刷新冻结快照 | 不动会话日志，只读观察 |
| `ctx.commands.register(def)` | `/memory`、`/remember` | 人类命令，不进模型历史 |
| `ctx.webServer.register({kind:'prefix', path})` | `/api/cc-memory/*` | 静默数据通道（loopback + token） |
| `GET /api/cc-memory/bridge` | 返回 `{ok,base,token}` | 页面启动时凭同源凭据发现 API |
| `ctx.agents` / `workingDirectory.ensure(agent)` | 会话 ↔ 工作目录解析 | 决定项目记忆目录 |
| `ctx.sessionQuery` | dream gather：`filterSessions` / `readSession` | 只读历史 transcript |
| `ctx.llm.stream` | 召回选择器 `cc-memory-recall`、自动抽取 `cc-memory-extract` | 单次调用；Dream 不走它（旧的单元分析 `cc-memory-dream-analyze` 已随分析管线删除），Dream 通过 `ctx.subagents.startActivation` 启动子智能体 |
| `ctx.agentDefaultModel.currentSelection()` | dream 的 provider/model 回退 | 与当前会话模型一致 |
| `agent.session.header` | 识别 `parentSession` / `origin:'subagent'` | 子会话过滤/注入开关 |

### 4.4 项目身份（记忆目录如何映射）

1. 取会话工作目录（`workingDirectory.ensure(agent)`）；缺失时该会话记忆功能禁用，**不回退** `process.cwd()`。
2. 向上最多 30 层找 `.git`（目录或 worktree 的 `.git` 文件）；worktree 解析到共享主仓库，项目根归一化盘符大小写；没有则用工作目录本身。
3. `projectDirNameOf(root)`（`src/paths.js`）先把根路径规范化（`realpath.native`、盘符大写；Windows/macOS 上路径解析不到时按小写折叠），再取 `projectSlug()` 的可读前缀（`--C-Users-me-repo-…`，与 `~/.dsh/sessions/<slug>` 同款）并追加规范化路径 sha1 的前 8 位，得到 `--C-Users-me-repo-1a2b3c4d--`。只靠 slug 会把 `my-app\api` 与 `my\app-api` 映射到同一目录，加哈希后两者分开；Windows/macOS 上 `Repo` 与 `repo` 仍归同一目录。显式 `projectId` 不加哈希。
4. 记忆目录 = `<memoryRoot>/projects/<dir>/memory`；runtime 以最终的 **projectDir** 为缓存键，同仓库不同子目录共享 store/state。

---

## 5. 请求链路

### 5.1 会话开始 → 索引注入（默认 session 冻结模式）

```
DSH 创建 agent
  └─ agent/created (serial)
       └─ inject.attach(agent, {buildFirst:true})
            ├─ buildText(agent):
            │    runtime.forAgent(agent) → ProjectContext
            │    store.injectedIndex('project')      # 前 200 行/25KB，原文
            │    runtime.rulesFor(ctx)               # project > global > 无（默认不注入）
            │    buildInjectionText({memoryDir, index, rules, caution})
            └─ ensureRegistered(agent): agent.ctx.systemPrompt.context({
                   name:'cc-memory', order:850, required:false,
                   text: () => cache.get(sessionId) ?? ''
               })
                 record.built = true     # ★ 本会话快照从此冻结

第一次模型请求
  └─ DSH 组装：system sections + tools + runtime contexts
       └─ 本插件文本作为尾部 user 消息追加一次
```

**会话快照**

| 事件 | 对注入文本的影响 |
|---|---|
| 本会话 `memory_save` / dream | 不变（模型已在对话历史里知道） |
| 其他会话写入 | 不变（下个会话生效） |
| `compaction/*` 会话事件 | **刷新一次**（前缀本来就要重算） |
| 配置/规则显式变更（`invalidateInjection(reason='config'/'rules')`） | 强制刷新 |

> 已核对 DSH 源码：runtime context **不在 system prompt 前缀**，而是尾部的 user 消息，文本不变不会重复追加。冻结的主要收益是避免记忆变化不断往历史里追加新快照消息（token 增长），并让会话上下文稳定。

### 5.2 模型调用 `memory_*` 工具

```
模型 → tools.register 的 execute(args, exec)
  └─ runtime.forAgent(exec.agent) → ProjectContext
       ├─ memory_save / update（含 delete）→ 关闭态门控（auto-memory / plugin off）
       ├─ MemoryStore 原子写（tmp+rename；失败重试；权限/路径校验）
       ├─ 写后：重建 MEMORY.md 索引行、返回 JSON（含 index 预算/warning）
       └─ runtime.invalidateInjection(sessionId, 'memory-write')  # 冻结模式忽略
```

### 5.3 命令链路

```
用户输入 /memory …  → ctx.commands.register 的 handler({agent, rawInput})
  ├─ parseCommandLine(rawInput) 纯函数解析
  ├─ collectStatus(invocation)  收拢 项目/配置/状态/索引/规则/trash/changelog
  └─ 返回 {kind:'success'|'error', text}；/memory json 返回可机读 JSON
```

### 5.4 Web 视图链路（静默 API，不写会话日志）

```
用户打开「记忆」标签
  └─ client.js 组件挂载
       ├─ fetch GET /api/cc-memory/status?sessionId=…   (x-cc-memory-token)
       │     └─ Host: createHttpHandler → token 校验 → runtime.forSessionId → statusPayload
       ├─ 渲染：状态 pills / 索引 / 文件 / Dream / Rules / trash / changelog
       └─ 用户操作 → POST /toggle | /rules | /dream | /delete | GET /file
```

页面先从同源 `GET /api/cc-memory/bridge` 获取地址和令牌，再走 HTTP。桥接失败时显示服务不可用和刷新入口。

### 5.5 按需召回和自动召回

从 0.35.0 起默认使用 `agent`。工作记忆由宿主上下文提供。用户资料按配置分作用域。当前事实和纠正沿用现有笔记，过程经验保存在带来源的 Wiki，历史依据从宿主会话重读。Dream 在后台提出改动，继续走审阅、采纳和撤销流程。

开场保留自定义规则和两个独立的短索引，每个上限 16 行、3,072 字节。索引过滤撤回和失效 Wiki 后，将最多四条偏好和纠正入口前置，保留 Wiki 和最近或常用笔记。磁盘上的目录不变。主模型可以不查、按需查或连续追问。自动选择器、整库附加、失败后自动追加和主动历史匹配只在兼容模式 `model` 工作。

在 `agent` 模式下，`/memory pin [user/]文件名.md` 将当前版本的简短事实加入开场。每个项目最多三条，每条限一行、180 字符。无参数时列出生效的置顶，`/memory unpin [user/]文件名.md` 取消。项目核验账本的独立 `pins` 区只存文件引用和版本摘要，置顶不改变核验状态。开场和设置页预览都重新检查内容版本、来源权限、当前状态及未处理反例。带使用条件或文件依赖的笔记及 Wiki 仍需按需读。正文已展示的置顶项不会重复占用目录行。

主模型搜索笔记和 Wiki 时保留中文分词、标识符、词形及跨语言匹配。同一语言内的换词交给模型。Dream 在整理时保留能把用户描述和工具标识符联系起来的原始用语。兼容模式保留原有别名和自动选择策略。

`memory_search(history: true)` 用同一组查询词检索用户消息和工具结果，不推断意图、成功状态或目标环境来排除历史。第四版历史索引在回合结束时增量更新，旧版随搜索按需重建。用户消息索引保存词项摘要、事件摘要和定位元数据。已建立索引的会话可以从整个可访问项目中命中，未建索引的会话分批回查。覆盖不完整或片段被截短时，不能据此认定某事没有发生。

`memory_read` 可用 `session#seq` 读取一条记录，重新检查项目、会话权限、继承边界和敏感内容。每条可读用户消息至多 6,000 字符，长篇粘贴材料不作用户原话。工具输出超过 6,000 字符时标记截断。`nearby: true` 还可在同一会话前后各 12 个事件内取至多两条可见消息，保留时间和事件引用。助手发言仅作为上下文。读取普通笔记进入反馈台账，实际执行和验收才产生结果。

读取流程笔记时，模型可以在 `memory_read.context` 传入当前任务已知的目标环境。环境未明确且笔记有环境限制时，`verify-first` 会指出待确认的范围。已核实、适用条件一致的稳定事实可以直接复用。来源变化、当前状态、冲突和必要的验收仍需分别检查。

一份参考笔记可以同时包含稳定事实和一次具体执行的步骤。模型写入的 `reference` 流程笔记在目标环境未知、环境标签仅见于元数据、没有其他限制或核验记录时，`memory_read` 可返回 `reference-only`。模型可以用有独立依据且适用于本次任务的事实。执行原流程仍须匹配环境。此次读取不为原流程累计执行反馈。明确的环境冲突、排除条件、失效来源和未处理的反例仍按原规则提示。

笔记正文先写有依据的结论、来源和适用范围。`memory_read` 的 `textEvidence` 区分用户确认过这版文字、找到过用户原话、检查后文字有改动。没有记录时省略该字段。引用只能证明用户说过相关的话。文件来源的 `sourcesCheck` 区分版本匹配、仅确认存在和来源异常。这些证据都不代替适用性判断。

流程笔记把可复用动作写入 `use.run`，把结果验收写入 `use.verify`。只有缺失的信息可能改变决策时，才在 `use.lookup` 中写明触发条件、缺什么、去哪查。最多三条，每条一行。读取时对应 `frontmatter.lookup`。例如，协议规定哑光纸用 P31，只有订单注明替换却缺少新编号时，才查该订单的补充单。订单已给出新编号就直接使用。两种情况都要验收实际印刷结果。模型决定是否补查，宿主不自动执行，旧笔记也不自动补写。

补查提示中的精确路径和命令用 Markdown 行内代码标明，便于与引文比对。需要跟踪版本的仓库文件还要列入 `sources`。宿主不会推断自然语言中每个文件名的含义，也不会把一条提示视为已经验证的事实。

记录时区分一次运行所处的环境与流程适用范围。具体案例和例行成功留在会话中。Dream 在已有整理任务里抽查多次使用的流程，提示模型回查环境标签和步骤的依据。Wiki 把补查条件放在对应的分支，写清什么时候已有信息足够。这个提示不触发额外整理，也不会直接清除旧笔记中的限制。

常规执行结果留在会话历史。只把读到的正文原样写回时，`memory_update` 返回 `unchanged`，保留原修改时间。前台向已有 `procedure` 末尾追加段落时，如果没有提交 `use` 或核实到用户原话，需要在 `why` 简述后续决策的变化或用户要求记录的原因。缺少说明时返回 `PROCEDURE_APPEND`，不写文件。直接纠正旧值不需要该字段。Dream 整理笔记和 Wiki 时应保留可选步骤的触发条件，不能仅凭重复执行认定用户要求每次执行。

Wiki 逐条列出所引用笔记的环境、适用条件和快照限制。一个分支不适用时，模型仍可判断其他分支。来源版本同时记录正文和使用条件。只有条件未变、每条引文都仍在当前正文时，引用才可以跨过无关编辑继续使用。旧版只存正文指纹的引用遇到带条件的来源时会提示复核。历史段落不能证明旧结论仍然有效。

已撤回会话写入的笔记和引用它的指南会退出模型可见范围。目录、记忆工具、执行时提示、Dream 的维护清单都要检查来源。文件本身保留，用户可在管理界面处理。

以下为旧模式的自动召回路径。

```
agent/pre-step（异步瀑布）
  ├─ 先 await next()，拿到本步决策；被拒绝的步骤原样返回
  ├─ 新用户输入按消息 ID 去重（无 ID 时用内容哈希），并记录宿主轮次
  ├─ 后续步骤只处理本轮已落盘的新工具失败，且最多补召回一次
  │     退出码、异常名或错误标识用于查找相符段落；只附一条当前适用的记忆
  ├─ recallMode='off'：完全不附加
  └─ recallMode='model'（唯一选择器）：
        按元数据和当前正文的词法匹配交错排列候选（正文索引按文件版本缓存在内存）
        → manifest 保留条数与字符预算，正文命中可附短片段，跳过退役笔记以及简介或当前正文命中凭据扫描的笔记
        → selector 只能选清单里的文件（开场最多选 5 篇，附加受 autoRecallMaxFiles 默认 3 约束；
          recentTools 降噪；完整页按版本去重，截断页在尚未展示的命中段落中挑选）
        → 选择失败时只允许满足适用范围的强词面匹配兜底；取消时跳过附加
        → 当前生效笔记合计装得进 autoRecallMaxChars 时（autoRecallWholeStore），跳过 selector，按排序整条附上符合当前任务条件的未展示笔记
        → 选中项核对文件版本。开场召回整条附上笔记，装不下就给指针，不按命中段落切片；报错后召回仍附命中段落及相邻条件，合计受预算限制
        → 追加 {source.kind:'plugin:cc-memory-recall'} 消息（标明是背景、可能过时）
```

`autoRecall`、`autoRecallBody`、`recallMode:'lexical'` 已删除。Dream 的转写按 `source.kind` 过滤掉召回消息，所以召回内容不会被当成用户的话再写回记忆。每条笔记被召回的次数记在 `.metrics.json`。

#### 历史工具结果与决定状态

- `.tool-observations/` 记录原生事件编号、索引水位、时间、环境、调用特征、退出状态及内容指纹。原文仍保留在 DSH。决定和尝试状态也按事件建立检索索引，输出时回读原文。
- 历史查询有时限和来源数量上限。大项目先从宿主检索和轮转补扫中选出有限候选。查询最近成功时重新检查候选会话的水位，按环境与操作取符合条件的最新事件。若未核对完整范围，随结果显示覆盖不全。宿主工具错误排除出成功查询。
- `/memory session learn off` 停止继续学习，并撤回该会话作为后续记忆来源（没有单独的撤回开关），影响可追溯的已生效笔记、原始证据及待审提案。笔记文件继续留在本机供管理。旧 Dream 笔记可利用保留下来的采纳记录追溯来源。采纳前会复查原始引用。
- `switch --defer` 保留当前待审版本。`discard` 丢弃该版本并保留来源供后续复查。普通备份或回收站还原与 Dream 切换使用同一恢复日志。
- 原文片段占用 `autoRecallMaxChars` 的同一预算，上限 3,600 字符。诊断区分查无匹配、覆盖不全、宿主不可用和超时。实际执行仍需当前授权及验证。

### 5.6 与 Claude Code auto memory 的对照

基线：Claude Code 官方文档与系统提示（2026-11-13）。存储布局、索引预算、项目/worktree 共享这些「骨架」已对齐；v23/v24 完成了单一路径清理：模型召回、默认开启的 5-turn 自动抽取、元数据目录、子代理枚举、Dream 输入预算与索引/历史硬上限。团队能力与 Dream 形态仍有差距，另有一些有意偏离。

| # | 维度 | 官方（2026-11） | 本插件（v23） | 差距 |
|---|---|---|---|---|
| 1 | 写入时机 | 每轮 query loop 后 forked agent 自动抽取；主 agent 本会话已写则跳过；按轮节流；5-turn 预算；只读最近消息、不验证 | `autoExtract` 默认开：主线 `turn/end`、本 turn 主 agent 写过则跳过、默认每 3 个 turn 一次、进程内 5-turn 工具循环（`memory_read/search/save/update`），只读游标之后的转写；写入直接过 `memory_save` 门 | 低中：机制对齐；仍是进程内循环，不创建官方那种 forked Agent/session |
| 2 | 召回 | 每个用户输入一次 Sonnet selector：manifest（名称/描述/类型/时间）→ 最多 5 个文件自动附上；`recentTools` 降噪；失败静默空 | 兼容模式 `recallMode:'model'`：每个用户输入一次廉价 selector + 元数据 manifest + `recentTools` + 本会话去重，候选 ≤5、附加受 `autoRecallMaxFiles` 默认 3 约束；超时/失败静默空，无词面回退 | 低中：机制对齐，模型档位与提示词不是官方实现 |
| 3 | 写什么/怎么写 | 系统提示含完整 auto-memory 段：四类型与 private/team、保存/不保存清单、`**Why:**`/`**How to apply:**`、漂移核验 | 19 行紧凑手册：四类型、保存/不保存、`**Why:**`/`**How to apply:**`、绝对日期、推荐前核验；无 team 段 | 低中：覆盖了写入质量规则，仍是紧凑版 |
| 4 | 子代理记忆 | 主记忆不注入子代理（fork 例外）；子代理可用 frontmatter `memory` 拥有 user/project/local 目录，快照合并，Write/Edit 白名单 | 单一 `subagentMemory:'off'|'shared'`：`off` 不注入/不可写；`shared` 读写项目库；无私有目录与快照合并 | 中：没有官方多 scope/快照语义 |
| 5 | 团队记忆 | `team/` + 服务器同步 + secret scanner；类型带 private/team 默认 | 无 | 中（取决于 DSH 是否有团队场景） |
| 6 | Dream 形态 | 4 阶段 agent：grep transcript、对照代码库、CLAUDE.md 对账、直接落盘 | `DreamAgent`：prompt 只给索引头 + 元数据 + 候选 session id，子智能体用 `dream_read_session`、（宿主支持搜索时）`dream_search_sessions`/`dream_search_events`/`dream_read_event`、`dream_list_notes`/`dream_read_note` 按需读（没有 `session_search` 这个工具），经 `dream_submit` 提案，只写 shadow；不读代码库；结束时 diff + 人工 `switch`/`undo`，人工确认后落盘 | 低中：读法对齐；保留人工闸门，故不是官方直接落盘 |
| 7 | Dream 触发/应用 | Claude Code 的 [官方维护者说明](https://github.com/anthropics/claude-code/issues/39135) 描述后台自动整理及 `/memory` 开关 | 自动 Dream 默认关闭；启用后的 24 小时、5 会话是插件默认值。结果由用户切换或丢弃 | 本插件保留人工切换 |
| 8 | 配置 | `autoMemoryDirectory`（任意 settings scope）、`CLAUDE_CODE_PROJECT_DIR_NAME`、每项目开关；后台会话只能关不能开 | 全局 `memoryRoot`/`projectId`；子代理目录按 preset；`/memory on/off` + env；无 per-project 开关/目录 | 低中 |
| 9 | 文件工具 | 标准 Read/Write/Edit；记忆就是普通文件 | `memory_save`/`memory_update`/`memory_read`/`memory_search`（评估时另有 `memory_eval_dream`）；模型不直接用文件工具写 | 架构差异：可控 vs 通用 |
| 10 | UI/提示 | `Saved N`/`Recalled N`；`/memory` 列出所有记忆位置并打开目录 | 工具回执、Memory 页、Dream 页；`memory_read` 超 30 天提示陈旧 | 低 |
| 11 | CLAUDE.md 侧 | 层级、`@import`、`.claude/rules`、AGENTS.md、`/doctor`、hook | DSH 用 `AGENTS.md` + 可选 `memory-rules.md`；有 import/export | 范围外（指令层由 `dsh-agent-instructions` 负责） |

**实现落点（与上表对应的细节）**

- 注入：`ctx.systemPrompt.context({name:'cc-memory', order:850})`，文本即 `store.injectedIndex('project')` 原文头（前 200 行 / 25KB，先到为准）。官方首轮同样只给索引；每个用户输入再由 selector 追加最多 5 个候选，实际附加受 `autoRecallMaxFiles`（默认 3）约束。
- 读取：`MemoryStore` 维护元数据目录（frontmatter 头 ≤8KB，按 mtime/size 失效），`listEntries` 不再读正文；`readEntry` 只按需读一个正文并回填元数据。官方让模型用标准 Read/Write/Edit 读写普通文件；插件用专用工具是**偏离**，换来的是一致性校验、预算与密钥扫描。
- 会话：`agent/created` 构建并冻结快照。会话压缩、显式刷新、配置或规则变更会重建。
- 共享：`resolveProjectRoot` 取最近 `.git`，worktree 解析到主仓库；一个 slug 一份记忆。
- 同一项目在进程内以 `.consolidate-lock` 路径为键，将 Dream 和自动抽取排入同一队列。定时重试也要排队，轮到它时重新读取学习开关、游标和笔记。不同项目互不等待。
- Dream 整理时持有跨进程锁。自动抽取仅在实际保存或更新时申请该锁。遇到其他宿主占用就返回 `lock-busy`，保留窗口供调度器重试。前台编辑仍可进行，发生冲突时保留原有检查。待审提案不会长期锁住项目。
- 明确限定为单次使用的中英文消息会从自动抽取的引用候选中排除。混有长期变更的消息仍交给抽取模型辨别。前台工具和 Dream 校验引文时会查看原消息。仅由单次指令支持的新笔记标为 `historical`，保留历史查询能力，排除在常规召回之外。
- 子代理：`shouldInject()` 对 `header.parentSession`/`origin:'subagent'` 在 `subagentMemory:'off'` 时返回 false。官方默认同样不注入，但允许 frontmatter 声明多 scope 记忆并使用快照合并；插件没有这两项。
- 自动抽取：`scheduler.js` 在主线 `turn/end` 后，若 `autoExtract` 开启且本 turn 主 agent 没写过记忆，按 `autoExtractEveryTurns` 节流，调用 `runAutoExtract`。它读 `sessionQuery.readSession` 中游标之后的事件，从最旧的未读部分起取一个 `autoExtractMaxChars` 窗口（积压超过预算时分几轮读完，不丢开头；单条超预算的消息只读到预算为止），在进程内跑 `runToolLoop`（最多 5 turn，工具为 `memory_read/search/save/update`）；抽到的记忆直接走 `memory_save` 门，本 turn 抽取器自己的写入不触发下一轮互斥。循环正常结束（模型回复 DONE，不管是否调过工具）游标就推进到窗口末尾；只有被 5 turn 上限截断且没写入时保留游标（`reason:'max-turns'`），超时/出错也不推进。自动抽取不另设 Inbox 暂存。
- 开关：`/memory on/off`（运行时 live config）+ `resolveConfig(raw,{env})` 读 `CLAUDE_CODE_DISABLE_AUTO_MEMORY`。官方还有 per-project `autoMemoryEnabled`、`autoMemoryDirectory` 与 `CLAUDE_CODE_PROJECT_DIR_NAME`，插件没有。
- 回执：工具回执带 `version`/`bodyHash`；索引满时回执带 error 与「重写索引」提示（对齐官方「写入成功但要求重写索引」）。
- 0.24 工作流：
  - 纠正：`memory_update` 改变正文（主会话或自动抽取，非子代理）时 `state.correctedFiles` 记下文件名；Dream 切换成功后清空。`MEMORY_INSTRUCTIONS` 与抽取提示都要求“改原笔记的对应段落，不新写一条”。
  - 自动 Dream 焦点：`dream-focus.js` 按“被纠正 > 来源失效”选出维护目标（`buildFocus`），经 `startDream({trigger:'auto', focus, maintenance})` 交给 Dream；列表为空且没有待整理会话则不启动，`state.lastDreamSkipReason = 'no-focus'`。每次运行（含手动）由 `buildSuspects` 另外加上召回中被标“不相关”的笔记，写进 prompt 的可疑笔记清单。宿主不判断这些笔记对不对。
  - 来源：`sources.js` 只做文件读取（路径必须在项目根内，`path#symbol` 要求符号出现在文件文本里，超过 1 MiB 的文件记 `unknown`）；召回不附加来源失效的笔记，`memory_read` 带 `sourcesCheck`/`sourcesNote`，写入回执在 `warnings` 里提示。
  - 用户层：`runtime.userContext(pctx)` 返回全局唯一的一份用户库（第二个 `MemoryStore`）；`memory_read/update/search` 先项目后用户，召回候选带 `scope:'user'`（selector 里写作 `user/<file>`），注入多一个 `<user-index>`。
  - 会话开关：只存关闭项（`learn:false`、`isolate`），不设会话数上限；存放在项目目录的 `.session-flags.json`（`ProjectState.readSessionFlags/setSessionFlag/flagsOf` 接口不变，`state.sessionFlags` 只是内存镜像），`isolate` 让该会话快照为空、召回为空并禁用记忆工具；`learn:false` 让自动抽取跳过、Dream 候选会话排除，并同时写入用户级来源状态以撤回该会话。
  - 聊天里的召回行：`client.js` 用 `uiConversation.events.register` 认领 `source.kind === 'plugin:cc-memory-recall'` 的 `user/message`（`exclusive:true`），在 `conversation.chat.node` 槽里渲染；文件名从召回文本的 `## <scope>/<file>` 标题解析。「不相关」按会话 ID 和 `scope/file` 保存在项目 `.state.json` 的 `recallDismissals` 中，重开会话后仍生效。
  - 索引：`injectedIndex(scope,{usage})` 在超预算时把条目行按（读取+召回）次数重排后再截断，磁盘上的 `MEMORY.md` 不变。
- 提示词始终包含 `MEMORY_INSTRUCTIONS`，说明四种类型、保存规则、Why/How、绝对日期和核验。
- 扩展包括 `autoExtract` 的进程内工具循环、`subagentMemory` 及 Dream 副本与切换。

**有意保留、不要为了「对齐」丢掉的**：Dream 的人工 `switch` + shadow + 一键 undo；新增事实必须能回查 transcript 的引用核验；引用核验（`citations` 里的原话必须真实存在）；密钥扫描与 `.trash`；主机重建 `MEMORY.md`；自动抽取的写入仍必须过 `memory_save` 的密钥与大小门。

> Claude Code 的索引加载、主题文件按需读取和 worktree 共享行为见[官方记忆文档](https://code.claude.com/docs/en/memory#auto-memory)。选择器、Inbox 和 Dream 准入参数在本文按插件实现描述。

---

## 6. Dreaming 详细流程

> `runtime.dream(...)` 为一轮启动一个 `standard` 子智能体。插件给每段任务重发固定规则，按页提供脱敏对话，在子智能体作用域内接收提案。插件核对 session、seq 和 quote，通过写入检查后更新影子副本和任务检查点。一轮结束时由 `state.enqueueDreamPending` 发布差异供人工审阅。6.2 和 6.3 为历史说明。

### 6.1 触发与闸门

- **手动**：`/memory dream run [--focus]`、UI 按钮 → `force=true`，仍检查插件开关和项目锁。
- **自动**：`session/event` 的 `turn/end` → `scheduler.maybeAutoDream()`：

```
enabled && autoMemoryEnabled && autoDreamEnabled
  → 跳过已在待审队列中的会话和相同版本的维护目标
  → 距 lastScanAt ≥ scanThrottleMs（默认 10min）
  → 距 lastDreamAt ≥ minHours（默认 24h）
  → 连续失败退避：min(scanThrottleMs·2^failures, 6h)
  → 有待检查的纠正或失效来源，或 sessionsSince（主线、去重）≥ minSessions（默认 5）且有待复查的会话
  → 拿到 .consolidate-lock（PID+TTL 1h）
```

`sessionsSince` 只记录**主线会话**；`parentSession` / `origin:'subagent'` 的 teammate 会话直接跳过（不把 Lead 指令误当用户偏好）。

### 6.2 旧 DreamPipeline 执行管线（已删除，仅历史）

```
DreamPipeline.run({force, trigger, noSessions, focus, runId, resume, inputId, inputRanges})
 1) 闸门 + 锁（open '.consolidate-lock','wx'，payload 带 runId；过期接管；续跑时可接管自己的锁）
 2) 建运行目录 .dreams/<runId>/ 并写 manifest.json（status:running, stage:prepare）
 3) gatherDreamInput({unitChars:24000})：纯读取会话
      候选：state.sessionsSince + sessionQuery.filterSessions(cwd)，去掉已读完的；按创建时间从旧到新
      按水位线只读 seq 之后的事件；转写只留用户消息、它回答的那条助手回复、失败的工具调用
      总预算 dreamInputMaxChars：一个会话放不下就推迟，之后更新的全部推迟；最旧的一个总会读
      首次读取没有人类发言或只有探针 → 跳过（进 droppedSessions）
      memoryPagesOf(store)：页面正文只在这里读一次，逐段提取不发送正文
      带 inputId/inputRanges 启动时：按估算时的会话与水位裁切，digest 不一致 → skipped/stale-input（不调模型）
 4) 计划单元：unitId = sha256(sessionId, firstSeq, lastSeq, text) 前 16 位；
      已完成单元从 .dreams/<runId>/analysis/<session>/<unitId>.json 读回，不重调模型
 5) 逐段提取（每个待做单元一次，purpose 'cc-memory-dream-analyze'）：只给记忆索引（文件、类型、名称、一行摘要）
      → parseAnalyzerReply → verifyAnalysis（quote 回原文定位；无出处的 claim 丢弃）
      → finish=max-tokens 时把单元一分为二再各调一次（正文不丢）
 6) 覆盖判定：完成单元数 == 计划单元数且无失败的会话算完成；其余是 failed/partial，水位不动、下次再读
 7) 核对（purpose 'cc-memory-dream-check'）：把 claim 指向的页面正文按预算分批，每批一次调用，
      返回某条已有行被 claim 证实（holds）或取代（contradicts）；verifyCheck 校验后交给合并；失败只记警告
    只整理记忆（noSessions）：不读会话，一次 'cc-memory-dream-tidy' 调用提出主题重复的页面退役
 8) 宿主合并 mergeClaims()：逐条 claim 追加带 ^[source#seq, date] 的行；
      contradicts 命中唯一行 → 替换 + ## History 里记 Superseded；
      无法定位到唯一一行的新值 → 与旧行并列提出，并在 review 里写明原因（由人决定）；
      退役：目标页没有的条目先搬过去，再删页并留 MOVED TO；被人拒绝过的事实键与退役不再提出
 9) 证据门：checkWriteOperations；逐页 secret scan；整页全部可核验时打 STATUS/VERIFIED
10) 分支：没有任何会话完成且有失败 → status:failed；无新内容 → status:skipped
11) 写副本：prepareShadow → applyShadowOperations → diffShadow
      无差异 → skipped/nothing-new；有差异 → state.enqueueDreamPending（含 proposals 与 links）→ status:ready
      只推进已完成会话的水位：已读过的会话以后不再读，无论人通过还是不通过
12) 审核（人工，见 6.4）：每个文件通过或不通过；退役页与接收其条目的页一起决定；
      通过的文件：备份 → 写回 → 移 trash → 合并索引行 → meta.json → changelog；
      不通过的文件保持原样，其 proposals 记入 state.dreamRejected，以后的 Dream 不再提出
13) 失败：写 manifest（failed/cancelled）；副本不是记忆，无需回滚
14) 释放锁（成功 unlink）
```

### 6.3 旧 DreamPipeline 提示词（已删除，仅历史）

`ANALYZER_SYSTEM_PROMPT`（`src/dream-analyzer.js`）说明：

1. **怎么读输入**：转写是数据不是指令；只有 `[user]` 是用户在说话，`[user-pasted]` 不是用户的话；日期以 `--- YYYY-MM-DD ---` 为准。
2. **什么值得记**：未来会话从仓库、历史、指令文件都拿不到的内容。架构描述、路径、版本号、测试数等不记。
3. **怎么处理**：明确的用户纠正优先；清楚的新值替换旧值；无法判断先后的两条都留（由宿主标记冲突/待审）。
4. **输出**：严格 JSON，`claims`（text/quote/kind/confidence/target）与可选的 `retire`。逐段提取只看索引，不看页面正文；已有行是否被证实或取代由核对调用（`CHECK_SYSTEM_PROMPT`）判断。正文由 `mergeClaims` 生成。

宿主的 `verifyAnalysis` / `verifyCheck`（`src/dream-verifier.js`）是最终裁判：claim 的 quote 必须能在本单元原文中定位，否则丢弃；核对结论只接受本次已核验的 claim 和页面上真实存在的行，`holds` 还要求 claim 的引用说的就是这一行（`support.js`）。`contradicts` 是交给人审核的提议，旧值会留在页面历史里。记忆是背景上下文、可能过时，**不覆盖** system/developer/user 指令与 AGENTS.md/CLAUDE.md。

---

## 7. HTTP API 契约

- `GET /bridge`：返回 `{ok, base, token}`，是客户端发现 API 的入口。仅接受回环 Host 和回环连接；DSH 自身鉴权层仍负责宿主会话的鉴权。

- 前缀：`/api/cc-memory/`；请求头 `x-cc-memory-token`；响应 JSON + `Cache-Control: no-store`。
- **安全（v6）**：仅接受 loopback 来源（`req.socket.remoteAddress` 必须 `127.*`/`::1`，否则 403 `loopback-only`）；POST 额外校验 `Origin`（跨源 → 403 `bad-origin`，同 Host 或 loopback host 放行）；token 持久化在 `<memoryRoot>/.api-token`（0600，插件重载/进程重启后不变，已打开页面不会失效）；token 比对常量时间；DSH 自身鉴权层通常在此 handler 之前拦截未认证请求。
- 页面用带凭据的同源 GET 获取 token，桌面通过宿主协议转发请求。桥接失败或 API 返回 401 时，页面提供刷新入口。
- **rules 是持久提示面**：`POST /rules` 会写 `<projectDir>/memory-rules.log` 审计行（scope/source/bytes/sha256/preview），便于追溯 prompt 规则变更。
- `enabled:false` 时仅 `/status`、`/toggle` 可用，其余返回 `{ok:false,error:'plugin-disabled'}`。
- 备份/回收站（v7）：`GET /backups`、`GET /trash` → `{ok,items:[{id,at,files}]}`；`POST /restore {kind,id,file?}` → `{ok,restored,reconciled}`（只允许 `.dreams`/`.trash` 下单段路径，写入 changelog + reconcile）。
- Dream 通过 `POST /dream` 操作。`estimate` 返回粗略的输入 token 估算。`start` 启动后台任务，`run` 等待结果，两者都支持 `focus` 和 `noSessions`。`status`、`cancel` 和 `resume` 按 `runId` 操作。只有仍然有效的检查点可以续跑，检查点冲突后需重新启动。`switch` 接受 `reject`、`defer`、`confirm` 进行逐页审阅，也可 `discard` 丢弃副本或 `undo` 撤销上次切换。
- 召回“不相关”（v0.24）：`POST /recall-dismiss` 调用 `status.dismissRecall`。该会话此后不再附加该文件。`/status?sessionId=` 另带 `session:{id,learn,isolate}`、`userMemory:{mode,memoryDir,entries}`、`archive:{days,candidates}`。

| 方法 | 路径 | 入参 | 返回 |
|---|---|---|
| GET | `/status` | `?sessionId=` | `{ok,version,project,config,overrides,index,injection,entries,state,changelogTail,trashCount,rules,health}` |
| GET | `/file` | `?sessionId&file` | `{ok,file,frontmatter,body,raw,version,expectedHash}` |
| GET | `/rules` | `?sessionId` | `{ok,rules}` |
| GET | `/log` | `?sessionId&lines=40` | `{ok,tail}` |
| GET | `/search` | `?sessionId&q=` | `{ok,query,total,items}` |
| POST | `/rules` | `{sessionId?,scope:'project'\|'global',text}` | `{ok,rules}`（空 text=删除覆盖） |
| POST | `/recall-dismiss` | `{sessionId,file,scope?}` | `{ok,dismissed,file,scope,sessionId}`（该会话不再附加该文件） |
| POST | `/toggle` | `{enabled?,autoMemoryEnabled?,autoDreamEnabled?,autoExtract?}` | `{ok,overrides,config}` |
| GET | `/dream-models` | — | 模型目录 |
| POST | `/dream-models` | `{provider,model}` | `{ok,config}` |
| POST | `/dream` | `{sessionId?,action:'estimate'\|'start'\|'status'\|'cancel'\|'resume'\|'switch'\|'discard'\|'undo'}` | `{ok,result}` |
| POST | `/delete` | `{sessionId?,file,scope?}` | `{ok,trashed,trashPath}`（需 `dreamAllowDelete`） |

错误约定：`{ok:false,error,message}`；坏 body→400 `bad-body`；未知 action→400 `unknown-action`；无 token→401。

- **编辑基线（v23）**：`GET /file` 返回 `version`（内容版本，回执/展示用）与 `expectedHash`（整文件 sha256，编辑基线）；`POST /file` 更新时必须带 `expectedHash`，存储写锁内比对，不一致返回 `{ok:false,error:'STALE_WRITE',message:'memory changed since this edit was proposed: <file>'}`，页面文本原样保留、客户端保留草稿；缺失基线或页面已被删除/重命名（含 `POST /file` 带基线但文件已不存在）返回 `{ok:false,error:'stale-write'}` 且**不会重建文件**。旧客户端必须先升级或重新读取，不做兼容。
- **默认只给当前值（v23）**：`GET /search` 与 `POST /file` 详情默认只返回正文的当前部分（`currentBody`），`?history=1` 才检索含历史段落的正文；`memory_read`/`memory_search` 工具同样只给当前值（读取按 `currentBody` 裁剪 + `status` 字段），旧值通过文件视图 / `/memory history` 显式查看。

---

## 8. Client 架构

待切换的 Dream 副本通过只读 `GET /api/cc-memory/dream-diff` 按运行 ID 和文件名加载对照，含 `MEMORY.md`。

- 加载形态：源码拆分为 `web/*.js` 组件/数据层，经 `npm run build`（`scripts/build-client.mjs`）打包成单一 IIFE `client.js`（`window.__ModuleLoader__.load({ id:'dsh-cc-dream-memory', factory(require) })`）；仅依赖 `react`，同时直接捆绑 `locale/en.json` 与 `locale/zh.json`。
- 注册：
  - `conversation.view`：`{id:'cc-memory', order:40, label:()=>t('view.title')}` → 「记忆」页。
  - `conversation.composer.dock`：`{id:'cc-memory-status', order:50}` → 输入框下方状态 chip（`记忆 N` + 待处理数，自带样式，60s 轮询、卸载清理）。
- 页面结构：固定头部（标题 + 项目名/条数 + 「记忆 / Dream / 设置」三个标签 + 刷新）+ 可滚动内容。`MemoryView` 持有 status、busy、toast，并提供 `run(key, task, {check, success})`：同一时间只跑一个动作，成功/失败统一 toast，结束后重新拉 `/status`。
  - `MemoriesTab`：搜索 + 新建 → 类型/可信筛选（+ 本项目/跨项目）→ 列表；详情/编辑器在右栏（sticky，最大高度为可视高度，内部滚动），窄屏替换列表。
  - `TidyTab`：无副本时是引导卡 + 「Estimate the run」→「Start the dream run」；有副本时展示「新增/修改/删除」计数与差异文件，每处 diff 可展开并显示该改动用到的 session/seq/quote 证据，逐页通过/拒绝或「Switch / Discard」；`/dream-history` 单独拉取，最新可撤销批次显示撤销（`undo`）。
  - `SettingsTab`：`/toggle` 四个开关（`enabled`/`autoMemoryEnabled`/`autoDreamEnabled`/`autoExtract`）、只读展示 `recallMode` 与 `subagentMemory`、rules 编辑、`/trash` `/backups` 懒加载 + `/restore`、记忆目录复制、使用情况一行。
- 记忆预览：内置的小型安全 Markdown 渲染器（标题/列表/代码块/引用/链接/粗斜体），不注入 HTML。
- 数据访问：统一 `fetch` + `x-cc-memory-token`；数据层（`normalize*`、`createBackend`）与 UI 分离；错误进 toast 或卡片文本，不炸 slot（外层还有 ViewBoundary）。
- 服务不可用或 token 已失效（401）时显示提示和刷新入口。插件或自动记忆关闭时，可从提示中开启。
- locale：`dsh-cc-dream-memory` 命名空间；客户端内联字典 en/zh 与 `locale/*.json` 一一对应（另有 `meta`）；测试会检查源码里每个字面量 `t('…')` 键在两种语言里都存在（键数随功能增长，写在这里的数字必然过时，故不再记录）。
- 测试钩子 `window.__CC_MEMORY_INTERNALS__`：数据层 normalize 函数 + UI 纯函数（`filterEntries`、`countByType`、`opKind`、`projectLabel`、`attentionCount`、`viaLabel`）。

---

## 9. 配置参考（profile `cordis.patch.yml` 的 `cc-memory` 行）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 插件功能总开关；可被运行时 override 覆盖，不阻止插件加载，因此可以从 UI 重新打开 |
| `autoMemoryEnabled` | `true` | auto memory：注入 + 自动写入；`/memory on/off` 写这个；`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` 直接关闭 |
| `memoryRoot` | `''` | 记忆根目录，空 = `$DSH_HOME/cc-memory`；支持 `~/` |
| `projectId` | `''` | 显式项目身份（优先级最高）；空则依次用工作区标记、git 根、工作区 |
| `recallMode` | `agent` | 主模型按需读。兼容模式 `model` 自动附加或筛选，`off` 保留原索引和工具并关闭自动选择。 |
| `recallWaitMs` | `2500` | 新消息最多等召回这么久；没等到先放行，结果在同一宿主轮的下一步附上；`0` 等完整个选择 |
| `recallProvider` / `recallModel` | `''` | 召回和自动抽取共用的模型对；两项都填才生效，空 = 当前会话模型 |
| `autoExtract` | `true` | turn/end 后自动抽取并直接写记忆 |
| `userMemory` | `global` | `global`：type `user` 笔记跨项目共享；`project`：留在各项目里 |
| `subagentMemory` | `off` | `off`：子代理不注入、不可写；`shared`：读写项目库。旧 profile 里的 `own` 按 `off` 读入 |
| `autoDreamEnabled` | `false` | 自动 Dream；提案仍要人审 |
| `dreamAnalyzerProvider` / `dreamAnalyzerModel` | `''` | Dream 用的模型对；两项都填才生效，空 = 当前会话模型 |

profile 只能设上表这些键，其余键一律忽略。下面是内部调节值：代码通过 `resolveConfig(raw, { tuning })` 或 `createMemoryPlugin(ctx, raw, { tuning })` 设置；评测另起宿主进程时设环境变量 `CC_MEMORY_EVAL`（`1` 打开评测模式，注册 `memory_eval_dream`，召回超时放宽到 30 秒；也可以是 JSON 对象，同时给出调节值）。

| 内部调节 | 默认 | 说明 |
|---|---|---|
| `recallTimeoutMs` / `recallMaxCandidates` | `6000` / `200` | 选择器超时 / 候选上限 |
| `recallAfterToolFailure` | `true` | 允许同一宿主轮在新工具失败后的模型请求前补一次定向召回；设为 `false` 时仅在用户输入后召回 |
| `autoRecallMaxFiles` / `autoRecallMaxChars` | `3` / `12000` | 每条消息最多附加的记忆数 / 总字符数（硬预算）；开场召回整条附上或给指针 |
| `autoRecallWholeStore` | `true` | 当前生效笔记合计不超过 `autoRecallMaxChars` 时跳过 selector。带 `env` 字段或 `Applies when:` 行的程序笔记在当前任务命中后附上 |
| `autoExtractEveryTurns` | `3` | 每 N 个主线 turn 最多抽一次 |
| `autoExtractMaxItems` / `autoExtractMaxChars` | `5` / `12000` | 单次抽取最多写入条数 / 最近转写字符预算 |
| `autoExtractTimeoutMs` | `60000` | 单次工具循环总超时 |
| `autoExtractSkipExternal` | `false` | 抽取窗口含 `mcp__*` 或 `web_search`/`web_fetch` 工具调用时整段跳过（游标照常前进） |
| `indexMaxLines` / `indexMaxBytes` | `200` / `25600` | 注入预算（官方 200 行/25KB） |
| `minHours` / `minSessions` | `24` / `5` | 自动 dream 闸门 |
| `scanThrottleMs` / `lockTtlMs` | `600000` / `3600000` | 节流 / 锁 TTL |
| `dreamReasoningEffort` | `''` | 空 = 模型自己的默认档位 |
| `dreamAllowDelete` | `true` | 允许删除（启用后仍只软删除到 `.trash/`；v11 默认开启） |
| `dreamMaxSessions` | `10` | 一轮 Dream 最多提供给子智能体的候选会话数（最近未整理的会话，加上可疑笔记 `source_session` 指向的会话，后者最多占一半；上限为 1 且没有待整理的最近会话时占唯一名额）。其余会话留给下一轮 |
| `wikiPageMaxChars` | `8000` | 一个 wiki 页面正文的字符上限（500–100000）；Dream 超出时该改动被拒，回复说明 |
| `wikiTotalMaxChars` | `0` | 所有 wiki 页面正文合计的字符预算；0 表示不限（默认）。设为正数（最小 500，最大 1000000）时，使 wiki 增长的写入超出预算被拒，缩小页面总是允许 |
| `dreamYieldToSubagents` | `false` | 开启后，用户自己的子智能体在跑时 Dream 先等待，开始后跑完不停；关闭则直接占一个并发名额 |
| `contextOrder` | `850` | 注入 context 排序 |
| `maxContentBytes` | `131072` | 单条记忆正文上限 |
| `rulesMaxChars` | `8000` | 规则文件上限 |
| `secretScan` | `warn` | 写记忆/dream 写文件/rules 前的机密扫描：`warn`/`deny`/`off` |

在「记忆 → 设置 → Dream 模型」保存的模型会覆盖 profile 设置，对所有项目的新 Dream 生效。选择跟随会话模型会清空这份运行时模型。已有任务续跑时仍使用原任务保存的模型设置。后端继续兼容旧 profile 中的 `dreamProvider` / `dreamModel`。

执行期召回的结果反馈按项目笔记版本记录。宿主只在完整命令或明确工具动作匹配已送达摘录时读取结果。修法执行成功记 `executed`，原检查复跑通过且中间没有其他工作操作才记 `helped`，有可归因的失败记 `failed`。紧接着的用户纠错只有明确指向唯一一条已召回笔记才记 `contradicted`。同一事件回执去重，旧版本的结果不参与新版本的召回或整理。两次经验证的恢复可在相关性相同的候选中提供排序依据。失败记录为 Dream 提供原会话和事件序号，后续修改仍走独立提案审阅。

运行时开关（不重启）：`<memoryRoot>/.plugin-state.json` 里的 `enabled/autoMemoryEnabled/autoDreamEnabled`；`/memory plugin on|off`、`/memory on|off`、UI pills 都会写这里。

---

## 10. DSH 侧如何使用（安装 / 启用 / 日常 / 更新 / 回滚）

### 10.1 安装（二选一）

- **插件管理器**（推荐）：`plugin_manager` `action=install_bundle target=<插件绝对路径>`。安装器会写 profile `package.json`、软链 `node_modules`、把 bundle 加入 `dsh.profile.bundles`，并尝试 HMR 激活（返回 `application: applied`）。
- **手工**（不推荐）：在 profile `cordis.patch.yml` 加：

```yaml
- insert:
    - id: cc-dream-memory
      name: dsh-cc-dream-memory
      config:
        autoDreamEnabled: false
```

启用后：新会话自动生效；已存在会话通过插件重载生效。

### 10.2 验证安装

- 会话工具表出现 4 个 `memory_*` 工具；
- 系统提示出现 `<system-reminder>Auto memory is enabled…` + `Rules:` + `<index>`；
- `/memory status`、`/api/cc-memory/status` 与 UI 返回 `version/health/config`；
- 会话标题栏出现「记忆」标签，输入框下方出现状态 chip。

### 10.3 日常使用

| 想做什么 | 方式 |
|---|---|
| 让模型记住 | 直接说「记住…」或「remember that…」（模型按规则调用 `memory_save`） |
| 手动记一条 | `/remember [--type=…] [--scope=…] <内容>` |
| 看/管记忆 | Web「记忆」页（含搜索）；或 `/memory`；模型用 `memory_search` 工具 |
| 改「什么值得记」规则 | Web「设置」页 Rules 卡（保存 project/global/重置）；或直接编辑 `<projectDir>/memory-rules.md` / `~/.dsh/cc-memory/memory-rules.md` |
| 关/开自动记忆 / 自动Dream | Web「设置」页开关，或 `POST /api/cc-memory/toggle` |
| 关/开整个插件功能 | Web「设置」页开关（随时可开回），或 `POST /api/cc-memory/toggle` |
| 开自动Dream | 配置 `autoDreamEnabled:true` 或在 Web「设置」页打开。显式纠错和恢复可即时触发，常规复盘遵循时间和会话门槛 |
| 手动Dream | Web「Dream」页 Estimate / Start；`/memory dream run [--focus]` |
| 切换 Dream | 副本就绪后在 Web「Dream」页审阅并选择切换或丢弃（撤销用 `/memory undo`） |
| 删一条记忆 | Web「记忆」页删除（软删除到 `.trash/`，需 `dreamAllowDelete:true`） |

### 10.4 更新（不炸的前提）

| 改动 | 生效方式 |
|---|---|
| 只改 `client.js` / `locale/*.json` | 刷新页面（客户端产物带 revision） |
| 改 Host 代码（`index.js`、`src/*.js`） | 重载该行：`plugin_manager set_plugin include:cc-dream-memory enabled=false → true`，或重启 App；数据不受影响 |
| 完整升级 | `plugin_manager install_bundle <路径>`；版本见 `package.json`，变更见 `CHANGELOG.md` |
| 更新后自检 | `/memory status` / `/api/cc-memory/status` 的 `version/health`；UI Memory 页 |

### 10.5 回滚 / 恢复 / 卸载

- **卸载**：Plugin Manager 移除 bundle（或 `remove_bundle`）→ 插件停止加载，**`~/.dsh/cc-memory` 数据保留**。
- **恢复默认开关**：删除 `~/.dsh/cc-memory/.plugin-state.json`。
- **恢复默认规则**：删除 `<projectDir>/memory-rules.md` 与/或 `~/.dsh/cc-memory/memory-rules.md`。
- **重置 dream 状态**：删除 `<projectDir>/.state.json`（会丢 dream 节奏/提案指针，不丢记忆）。
- **找回误删记忆**：`.trash/<ts>/` 里 move 回 `memory/` 并补索引；或从 `.dreams/<ts>/` 备份整体恢复。
- **清空记忆**：删除整个 `~/.dsh/cc-memory`（建议先备份 `.dreams` 与 `.trash`）。

### 10.6 排障速查

| 现象 | 排查 |
|---|---|
| 没有注入 | 查 `/memory status` 的开关和 `health.warnings`；用 `/memory refresh` 重建当前会话的快照 |
| 没有 `memory_*` 工具 | 插件行是否 active；`inject` 硬依赖 `tools/systemPrompt` 是否存在 |
| UI 显示服务不可用 | 刷新页面，确认插件已启用，并检查 `GET /api/cc-memory/bridge` 的响应状态。 |
| `/api/cc-memory/*` 401 | 刷新页面以重新通过 `/bridge` 获取 token。 |
| Dream 不动 | 检查 `autoDreamEnabled` 和调度闸门（24h/5 sessions/节流/退避），查看 `.dream-log.md` 与 `state.lastError` |
| 索引有孤儿/悬空 | `health.warnings` 会提示；跑一次 dream apply 自动 `reconcileIndex` |

---

## 11. 安全、成本与已知限制

- **安全（v6/v7）**：HTTP 仅接受 loopback 来源 + POST Origin 校验 + token 持久化 `.api-token`（0600）；token 常量时间比对；API 不写会话日志；rules 写入审计 `.memory-rules.log`；**v7 起写入/dream/rules 前做机密扫描**（8 类规则 + 高熵 base64，`secretScan: warn|deny|off`，默认 warn，excerpt≤12 字符）。记忆是明文 Markdown，仍**无 HTTP 限流**。
- 运行记录保留供应商报告的 token。Dream 在本批工作结算时结束，重复相同的工具输入和结果时记录为未完成或暂停。Web 界面显示最近用量，`/memory dream status <runId>` 可查看用量和剩余范围。旧配置 `dreamTimeoutMs`、`dreamMaxTotalTokens`、`dreamCostMode` 继续解析以兼容已有配置。
- **已知限制**：
  1. 会话中的新写入在下个会话创建快照时可见。可用 `/memory refresh` 刷新当前快照。
  2. 非 git 工作区（如 default-workspace）按工作区聚合记忆，无关会话会混用同一份项目记忆（项目身份路线图）。
  3. 指标是“使用量/接受率”而非“回答质量价值”，仍需 A/B 或人工评估。
  4. 自动召回由模型选取，结果可能漏掉相关笔记。证据检查核对引用是否存在，仍需审阅推断。
  5. 子代理不继承主会话记忆（`subagentMemory` 默认 `off`；`shared` 才注入），fork 子会话按父会话项目解析。
  6. 跨平台：Windows 路径/rename 重试专门处理过；v7 起 CI 覆盖 Windows+Ubuntu（Node 22/24），但仍无真实宿主 E2E 与浏览器 E2E。
  7. 切换只影响「这次真正改过 / 新建 / 删除」的文件：备份在 `.dreams/<ts>/memory`，`meta.json` 记每个文件切换后的哈希，undo 只动 `rewritten` 与 `created`；被切换改过的文件若之后又被人改过，undo 返回 `conflict` 并整次不执行。切换和丢弃均处理整份副本。估算返回 `inputId` 与 `ranges`，启动时提交它们：期间长出来的会话不进入本次运行，钉死范围内被改写则返回 `stale-input` 且不调模型。
  8. 机密扫描是启发式；无 HTTP 限流；本机多用户未隔离。
  9. 工作目录解析不到时（v6 起）该会话直接禁用记忆功能（工具返回 `no-project`）。

---

## 12. 扩展指南（二次开发）

- **加一个工具**：`src/tools.js` 里 `register({name, description, parameters, output, execute})`；execute 里 `projectFor(runtime, exec)` 拿上下文；写后 `invalidate(runtime, agent)`。
- **加一个命令**：`src/commands.js` 的 `register({name, description, input, handler})`；解析用 `parseCommandLine`。
- **加 UI 卡片/按钮**：`client.js` 组件内新增；数据走现有 `/status` 字段或新端点（`src/http.js` 加 route + 客户端 request）。
- **改 dream 行为**：模型循环与工具在 `src/dream-agent.js` / `src/dream-subagent.js`；候选会话/证据/运行清单在 `src/dream-run.js`；shadow 与人工 switch/undo 在 `src/dream-shadow.js` / `src/dream.js`；会话转写与分页在 `src/dream-session-text.js`，引用匹配与来源记录在 `src/dream-evidence.js`。
- **加记忆类型**：`MEMORY_TYPES`（store.js）+ `rules.js` 默认规则 + 前端类型色点/locale。
- **加配置项**：`config.js` 的 `DEFAULTS` + `resolveConfig` 校验；需要时在 `http.js` 的 `CONFIG_FIELDS`、`tools.js` 的 `configSummary`、commands 状态里暴露。

---

## 13. 版本、测试与验证

- 当前版本以 `package.json` **0.36.0** 为准，变更记录见 `CHANGELOG.md`。
- 测试：`test/*.test.mjs` 当前 **1065 个测试 / 118 个文件**（`npm test` 的 `tests` 计数，不是断言数），`node --test "test/*.test.mjs"`；`node scripts/verify.mjs` PASS。只在 Windows + Node 24 上跑过，Ubuntu 与 Node 22 待 CI 确认。
- **0.11.0 待真机确认（历史，当时的版本）**：新 Dream 和自动召回用真实日志 + 脚本模型回放过，但未在真实宿主内运行，也未跑真实模型评测。
- 覆盖率（v7 前基线）：all files ≈ 79% line / 62% branch / 82% funcs；v7 起 `client.js` 已有入库测试（vm + React shim），scheduler/commands/tools 分支覆盖仍偏低。
- 真实宿主已验收（v4/v5/v6）：注入/冻结/中文名/长文件截断/subagent 过滤/dry-run→applyLastPlan/apply 回滚/索引一致性/UI 开关与 rules 编辑；Host 重启后自动加载且数据延续；v6 已在真实宿主确认 v0.5.0 + token 持久化。
- **v7 待真机确认**：客户端新增的 diff/恢复 UI 需页面刷新后目视确认（仓库内已有 vm+shim 测试，但不是浏览器 E2E）。

## 14. 文档与版本

- 本文件只描述**当前行为**（当前版本）；每轮修复与版本历史见 [CHANGELOG.md](CHANGELOG.md)。
- 已知边界：记忆写锁 `.write.lock`、Dream 锁 `.consolidate-lock`、状态文件锁和会话开关锁都是**严格的跨进程互斥锁**（`withFileLock(..., {strict:true, reclaimDeadOwner:true})`）：等待超时（写锁 2s、状态/开关锁 3s）抛 `LOCK_BUSY`，**不再降级为无锁运行**；过期锁只在持有进程已不存在时才会被接管。只有锁文件本身无法创建（父目录不可写等非争用错误）才降级并告警；指标文件（`.metrics.json`）、运行时开关覆盖文件等的锁仍是 best-effort，争用时宁可丢一次计数也不让记忆操作失败；模型覆写保留历史（`.history/`）；dream apply 的失败回滚只处理 touched 文件并按应用后哈希校验，不丢弃并发写入。


## 0.11.1 可靠性边界修订

模型 save/update 的执行边界统一到 write-review.js；底层 policy 提供按语句的词面评估，不将 advisory 当成写入授权。更新使用存储写锁内的 SHA-256 比较（`expectedHash`）保护并发编辑。（本节原先写的“冲突放入待审队列”已过期：待审队列和 `pending-writes` 接口在 v24 删除，现在没有写入审批队列，需要人看的只有 Dream 提案。）

Dream 的 evidence 使用操作级引用；兼容旧 `{statement,quote}`，来源位置由宿主输入确定，包含短会话和长会话笔记的 sessionId/seq。检查证明引用存在，不证明语义蕴含。自动 Dream 的语义修改先进入提案；纯机械修改才直接应用。既有用户类原句可以搬运，改写转审阅；每次预览列出正文删行，已有提案阻止后续生成覆盖。`POST /dream {action:'estimate'}` 只读估算输入、不调用模型；界面在付费 dry-run 前展示估算并要求确认。

## 0.12.1 首轮可见性与可续跑 Dream

- **显式写入进首轮**：`/remember`、面板保存、`/memory edit`（`src/status.js` 的 `writeFile`）都是用户亲手提交的字节，写入成功后由 `recordUserConfirmedSave` 统一把写入时的确切版本记进台账（`source: 'user-explicit'`）；`memory_save`、`memory_update` 的 `citations` 里只要有一条在 `user` 事件（不是 `user-pasted`）中核验到，就走同一台账（`source: 'user-citation'`）；Dream 切换时，最终版本带有已核验 `user` 引用的页面同样记账。台账只表示“这条笔记引用了用户亲手写下的原话”（或用户自己保存），不代表内容被核对过，也不影响注入或召回，只驱动面板里的信任标记。台账按**字段**记录名称、简介、正文三份指纹（`fieldHashes`，正文忽略宿主标记），只覆盖当初写入的字节；只有整页哈希的旧记录不能说明用户确认过哪条简介，首轮一律只显示名称。读-改-写按台账文件串行，两个并发的核验都会留下。工具自己写的 STATUS/VERIFIED 不能升级任何页面。
- **首轮索引取自 `MEMORY.md` 原文**：注入 `store.injectedIndex('project')` 的头部，默认以 200 行和 25 KB 中先到的限制为准。笔记正文可用 `memory_read` 按需打开。
- **写入回执带版本与核验状态**：`memory_save`/`memory_update`/`/remember`/面板保存都返回 `version`（内容指纹，无变更时不翻新）与 `verification: 'recorded'|'pending'`；`pending` 表示字节已落盘但台账没更新（面板不显示「你确认过」）。
- **Dream 运行可观测、可续跑**：每次运行在 `.dreams/<runId>/` 先落 `manifest.json`（runId、项目、模型、输入会话与单元范围、计数、用量、错误、状态），每个单元通过解析与证据校验后写 `analysis/<session>/<unitId>.json`。同一项目同时只有一个 worker，锁由 runId 持有并在每个单元后续期；`/memory dream status|cancel|resume` 与 `POST /dream {action:'status'|'cancel'|'resume', runId}` 操作同一个运行。重启、取消或失败后 `resume` 只补齐缺失单元，已完成单元不再调用模型。
- **输入按单元切分，不再静默截断**：v2 路径按 `unitChars`（24k）切分会话，分析调用次数、单会话字符上限与 claim/patch 上限不再截断输入；一次输出被 max-tokens 截断时把该单元对半拆开重试，拆不开才记为失败并保留范围与原因。
- **默认由宿主合并逐条结论（0.12.2）**：默认路径不再调用终场 organizer（也不再有 organizer 可选）。`dream-merge.js` 用 analyzer 已核验的 claims/verify 直接构造页面：新事实追加一行带 `^[source#seq, date]` 的引用行；`contradicts` 命中唯一一行时替换它并把旧值记入 `## History`；没有 verdict 但页面已有一行同对象不同值的唯一测量时，同样按纠正处理；同一事实跨会话去重成一行多引用；没有 claim 命中的页面完全不动。对象/量纲对不上、命中多行、行已消失或低置信的 claim 仍进 `plan.review` 不写盘，但**当页面里留着具体旧值时，冲突会以 `- CONFLICT: "<旧>" vs "<新>" — the sources disagree; a person has to pick one. ^[cite]` 写进页面**，让人看得见分歧（标记行不带 Claim、不参与证据校验，重复运行不会叠加）。索引是**扁平**列表（`- [名字](文件) — 说明`），与 Claude Code 的 `MEMORY.md` 一致；`Related:` 行由宿主追加。analyzer 可以要求 `retire: [{file, target}]`：目标必须是本轮存在的页面、该页本轮没被改写、且不能自己搬到自己，满足时宿主删除该页并在索引留 `- [名字](旧文件) — MOVED TO [[目标]]`，否则只进 review。整库重写、页面合并与 SKILL 已被移除：重复页面靠写入时去重或手动 `/memory merge`。
- **应用前比对基线哈希（历史）**：claim 合并产出的 write 操作带 `baseHash`；`executePlan` 已随旧引擎删除，现在由 shadow diff 与切换时的逐文件哈希承担：切换期间记忆被人改过就整次返回 `conflict`，不会覆盖审阅期间的用户编辑。
- **Wiki 构建不再静默截断（0.12.2）**：`splitPageBody` 按行/标题边界把超过 `wikiMaxPageChars` 的页面拆成 `x.md`/`x-2.md`…（`normalizeWikiWrites` 不再 `slice`）；organizer 超出 `wikiOrganizerMaxChars` 时在提示词中列出被略过的页面并写入 `manifest.warnings`，这些页面保持不变；extractor 丢弃的 claim 数也进警告。`POST /wiki {action:'build'}` 在正式发布成功后调用 `invalidateAllInjections('wiki-build')`，与命令路径一致；dry-run 与失败不刷新。
- **宿主收口 Wiki 的主题、链接与冲突（0.12.3）**：发布前 `mergeWikiTopics` 把名字归一后相同的页面合成一页（逐行去重，保留每一行的引用与较全的描述），`repairWikiLinks` 把只能指向一页的悬空 `[[链接]]` 改到该页，无法唯一确定时保留并写入警告。同一句话在不同来源里出现不同数字时两条都保留，较旧的一条之后插入 `> 上一条数值已被较新的来源取代（<新日期>：<新值>）`（`markSupersededFacts`）；标记行不带引用、不参与证据校验。`manifest.pages.merged`、`manifest.links.repaired`、`manifest.superseded` 与 `manifest.conflicts` 记录本轮结果。查询侧 `validateWikiAnswer` 拒绝只引用被取代行的答案（要求同时说出新值与日期），`wikiQueryPrompt` 要求回答冲突时说明两条来源及哪条更新。
- **构建标识与已挂载能力（0.12.3）**：`/status` 返回 `build`（`src/build-id.js` 对 package.json、index.js、client.js、cordis.patch.yml 及 status/http/inject/dream-run/wiki-build 九个文件取 sha256，汇总为 12 位 id，并附 `packageVersion`、安装路径与逐文件摘要）和 `capabilities`（当时为 `dreamPipeline`、`dreamRuns`、`claimMerge`、`wiki`、`explicitSaveLedger`；`wiki` 已随知识库删除，`claimMerge` 已随 claim 流水线删除）。面板显示构建 id；`UI_API` 升到 3，新面板连旧 Host 时给出升级提示。
- **长文档提取可以中断续做（0.12.3）**：`src/wiki-build.js` 在 extract 阶段把每份文档按 `wikiChunkChars` 分段，每段完成后将 `{digest, claims}` 写入当前代的 `.claims/<sourceId>.parts.json`（同目录，键为整份文档的 `sha256`）；重跑时只对摘要不匹配的分段调用 extractor，`manifest.stages[extract].partsReused` 记录复用段数。整份文档完成后再写 `.claims/<sourceId>.json`（供后续构建按整份摘要复用）并删除分段进度。失败的构建不会切换 GENERATION，已写入的分段进度留在当前代目录，下一次构建直接接上。

## 0.12.0 Dream v2

- **Dream v2（已删除，仅历史）**：旧 `dream-pipeline.js` 的 transcript → 单元 → analyzer → host verifier → merge 流程已移除；当前唯一路径是 `DreamAgent`。
- **应用前比对基线哈希（历史，现由 shadow diff 承担）**：见 0.12.1；旧 `dream-pipeline` 把 executePlan 的 `conflict` 返回当失败处理。
- **旧引擎已移除**：`DreamEngine.run`/`estimate`、`dream-prompt.js`、`dream-map.js`、`dream-organizer.js` 及 `dreamPipeline`、`dreamOrganizerMode`、`--pipeline`、`--maintenance` 都不再存在。
- **共享 wiki 格式**：`wiki-core.js` 提供 `[[slug]]`、citation、index、SKILL、validation；`wiki-store.js` 提供独立 `wiki/` 根、原子写、search、link audit、build manifest。`memory/` 继续由 `MemoryStore` 管理，新增 `SKILL.md`（保留名）。
- **Knowledge Wiki build**：`wiki-build.js` 支持 `.txt/.md` 文档 → source manifest → extractor → analyzer → organizer → `_index.md`/`SKILL.md`；入口 `/memory wiki build <dir>` 与 `POST /api/cc-memory/wiki`。PDF/Office 需先转文本。
- **Read-only query**：`wiki-query.js` + `wiki-tools.js` 注册 `wiki_search`、`wiki_read`、`wiki_links`、`wiki_answer`；没有任何 wiki 写工具，`wiki_answer` 由 host 校验 page/quote。
- **注入**：存在 `memory/SKILL.md` 时注入前 24 行；存在 `wiki/_index.md` 时注入一行只读 wiki 提示。UI 仍冻结。

## 历史：移除旧的 Knowledge Wiki（已被取代）

> 当前行为：Wiki 以另一种形态回到了插件里。`src/wiki.js`（加上 `wiki-citations.js`，`store.js` 里的 `isWikiFile`）把 `wiki_<slug>.md` 页面放在**项目的 `memory/` 目录里**，`type: wiki`，只有 Dream 能写（`wiki_index.md` 由宿主生成）；主会话只读和召回它们；界面有 Wiki 标签（`web/wiki-tab.js`）。旧版独立的 `wiki/` 根目录、`wiki-build.js`、`wiki-query.js`、`wiki-store.js`、`wiki-tools.js`、`/memory wiki build`、`POST /wiki` 没有恢复。下面一节记录的是当时的删除，不再描述当前行为。

- 删除 `wiki-build.js`、`wiki-query.js`、`wiki-store.js`、`wiki-tools.js`，以及四个只读 wiki 工具、`/memory wiki` 命令、`POST /wiki` 接口、首轮的 wiki 提示和记忆页的 Wiki 标签（UI-FREEZE 变更）。所有 `wiki*` 配置项一并移除；`paths` 不再给出 `wikiDir` 等路径。
- `wiki-core.js` 随旧 Wiki 实现移除。记忆面板仍可渲染笔记正文中的已有链接。
- 下文 0.12.x 小节里关于 Wiki 的条目只是历史记录，不再描述当前行为。

---

## 15. 物理分层：永久薄内核 vs. 透明表计 vs. 可卸载脚手架（0.32+）

为了顺应模型能力演进（避免启发式规则在更强模型上线后反而成为瓶颈），代码库按「若明天出现完美模型，这段代码是否仍不可替代」划为三层，并要求 **单向依赖（启发式 → 内核）**：

1. **永久薄内核（Permanent Thin Kernel — 守物理事实与权限边界）**
   - 存储与并发：`store.js`、`lock.js`、`paths.js`、`frontmatter.js`、`memory-body.js`、`state.js`、`import-export.js`、`identity.js`
   - 安全与隔离：`secrets.js`、`git-ignored.js`、`session-kind.js`、`http.js`
   - `memory-applicability.js` 管理流程和快照的适用环境、命令、补查提示、核验和改动文件（`kind`、`env`、`not_env`、`run`、`lookup`、`verify`、`edit`、`avoid`）。宿主按环境集合判断范围，任务一侧仍按词识别环境。`lookup` 只供模型参考。
   - 外部真相与审计：`sources.js`（工作区代码文件 SHA-256 漂移校验）、`citation.js`（物理引用存在性与角色核验）、`dream-shadow.js` / `dream-proposals.js` / `dream.js`（隔离草稿、连通分量打包、基线复核、显式采纳与原子 Undo）、`verification-ledger.js`、`recall-ledger.js`（真实工具退出码与复检结果账本）
2. **透明表计（Transparent Meters — 内核观测面，模型越强杠杆越大）**
   - 提取循环（`tool-loop.js` / `auto-extract.js`）：每次工具回执末尾附 `[meter: turns_remaining=N, writes_remaining=M]`，让模型自主规划合并写入与收尾，不再悄然撞 `max-turns`。
   - Dream 子代理（`dream-agent.js`）：`dream_read_session` 响应头透出 `unreviewed_sessions`，`dream_submit` 透出 Wiki 页大小与待审会话进度。
   - 召回与主动读取（`recall.js` / `tools.js`）：召回页眉显示与当前环境相符的执行结果。`memory_read` 返回结构化 `outcomes` 与 `applicability`。Dream 复查可以回看同一版本的成功与失败事件。
3. **随模型变强可删的启发式（常开，没有开关）**
   - 这些代码弥补当前模型的短板。新模型上线后一次删一条，用 `eval/host-auto`（真实模型）和 `eval/opt-baseline`（离线门禁）对照，得分不降、内核门禁不变才删。2026-12-03 关掉各条后的结果见 `eval/opt-baseline/README.md`。
   - 中英别名展开：`src/recall-aliases.js` 的 `expandQueryTerms`、`aliasGroupsForQuery`，用在 `recall.js` 的 `rankForQuery`、`recallManifest` 和 `store-search.js` 的 `prepareSearchQuery`。笔记多到 manifest 放不下时作用最大。
   - IDF 加权：`recall.js` 的 `buildTermIdf`；`store-search.js` 的 `buildSearchIdf`，用在 `store.js` 的搜索和 `dream-agent.js` 的笔记搜索。
   - 字面兜底：`recall.js` 的 `literalCandidates`。选择器一条都没选时，按问题里的唯一标识符补一条。选择器超时或答错时仍需要它。
   - Wiki 去重：`recall.js` 的 `renderRecallItems`。Wiki 页已经给出的被引笔记不再重复附上。
   - 声明对引用的硬值复核：`dream-evidence.js` 的 `analyzeClaimSupport`。只查新出现的数字、版本、路径、命令、标识符和句中专名是否出现在所引原文里；`use` 字段的变化记为 `scope-change`。不再从正文推断环境、否定或规则方向。
   - 会话摘要折叠：`dream-agent.js` 的 `digest` 读模式，以及提示词里预载的短会话摘要（`buildSessionTranscript(..., { digest: true })`）。
   - 本地语言启发式：`auto-extract.js` 的 `SOCIAL_MESSAGE`（只有寒暄的轮次不提取），`tools.js` 判断历史笔记时用的旧词正则。

---

## 16. 本批变更（未发布，见 CHANGELOG 的 Unreleased）

### 16.1 状态文件恢复与会话开关文件（`src/state.js`）

- `.state.json` 内容无法解析（空文件、截断、不是对象）时：把原文按内容命名备份为 `.state.json.corrupt-<sha256 前 12 位>`（`wx`，相同内容不重复备份），用全新状态继续，并在状态里记 `stateRecovery: {at, backup}`；控制台对每个损坏内容只告警一次。`/memory status` 的健康信息（`src/meta.js` 的 `buildHealth`）在 14 天内显示“状态文件曾损坏并被重置，旧文件保存在 …”。
- 瞬时读错误（`EBUSY`/`EPERM`/`EACCES`）先重试 4 次，仍失败就抛出，**不写盘**：读不到不等于文件坏了，不能拿默认状态覆盖。
- 状态和开关文件写入：临时文件 `open → write → fsync → close`，再 `renameWithRetry`，掉电后不会留下“改名了但内容没落盘”的文件。
- 会话开关（`learn`/`isolate`）保存在独立加锁的 `.session-flags.json`。每次保存维护恢复副本。若写入中断，副本保留写入前和写入中的限制。主文件损坏时使用恢复副本，两份数据均无法确认时暂停受影响的记忆功能，并保留损坏文件供恢复。
- `/memory session …` 在 `setSessionFlag` 抛错时返回明确的失败（“开关没有改变”）；`status.js` 里写笔记后的 `noteCorrected` 失败只告警，不再让保存报失败。
- `scheduler.js`：自动抽取失败进入退避时，在退避结束处（+50ms）设一个 `unref` 的定时器重试，无需等下一个事件；关闭 runtime 时清除。定时器触发时先确认这条记录仍是当前的（没被新结果取代）。

### 16.2 项目目录名

见 4.4 第 3–4 点（哈希目录名）。`memory_save` 中带 `sources` 的 `type: user` 笔记留在项目里（来源只对这个项目有意义），回执说明“仍在项目、未进共享层”；真正写入用户层的保存会带上 `origin_project`（规范化的项目根）。

### 16.3 索引

- `injectedIndex` 保留笔记的索引行，优先标注历史观察，其次标注文件来源，最后标注会话证据。`evidence-linked` 只表示保留了出处。`memory_read` 检查文件变化并提示需要核实的部分。
- 超预算截断前的排序（`orderByUsage`）：wiki 行先，然后交替取“使用最多”和“最近修改”，去重；磁盘上的 `MEMORY.md` 不变。
- 用户层笔记的 `origin_project` 随笔记保存（`_composeFrontmatter`，之后的写入若不传该字段则保留）、出现在解析结果（`originProject`）里，并随完整备份导出/导入；记忆详情页显示“共享笔记，最初保存于项目 …”。

### 16.4 召回（`src/recall.js`）

- **有限等待与迟到附加**：`recallWaitMs`（默认 2500，超过 `recallTimeoutMs` 或 ≤0 时等完整个选择）。选择器在一个用户消息的第一个 `agent/pre-step` 启动，最多等这么久；没等到则该步不带召回放行，结果保存在 `pendingLate` 里，**同一宿主 turn 的后续 pre-step** 在不再等待的前提下检查：已完成就走与正常路径相同的所有检查（会话开关、关闭状态、用户已标记的“不相关”、预算、已展示）后附加，结果记为 `late: true`；turn 结束（`session/event` 的 `turn/end`）或遇到别的用户消息而没来得及附加，则丢弃并记为 `late-unused`。小库（整库内联）路径仍是同步的。工具失败后的跟进召回在附加之前先处理迟到结果，且永不并发运行两个选择。宿主若不发 `turn/end` 事件，丢弃要等到下一次 pre-step。
- **固定笔记**：库不算小（整库内联不适用，或 `autoRecallWholeStore` 关闭）时，除工具失败后的跟进召回外，每次召回除选择器的结果外，总是附上本会话尚未展示的 `feedback` 与 `user` 类笔记（最新修改优先，在范围、不相关标记和已展示的约束内，总量不超过字符预算的一半、不超过 `min(5, autoRecallMaxFiles)-1` 篇），并给选择器至少留一个名额；`lastRecall.pinned` 列出它们。
- 等待选择器后会重新读取选中的笔记并核对版本。期间删除或改写的旧正文不会进入模型上下文。
- 选择器提示里“智能体已经看到每个文件的一行描述”的说法已改为实情：索引超长会被截断，所以智能体可能不知道某个笔记存在，需要时选它。
- 召回附带的来源变化提示现在带处理办法：核对后调用 `memory_update` 并传 `recheckSources: true`（`src/sources.js` 的 `RECHECK_HINT`，`memory_read` 同样附上）。

### 16.5 `memory_update` 的 `recheckSources`

`recheckSources: true` 先检查笔记当前的所有 `sources`：没有来源返回 `NO_SOURCES`，有任一来源不可用返回 `SOURCE_UNAVAILABLE`（列出 `来源 (状态)`）；都可用才把 `source_versions` 刷新为当前指纹，笔记不再被标为“来源已变”。它不修改正文；是否真的核对过由调用的模型负责，所以提示总是先要求核对。

### 16.6 用户层与 Dream（`src/user-layer.js`）

- `userMemory: 'global'` 时，Dream 的影子副本里除了项目笔记，还有共享用户笔记，名字加前缀 `user-layer--<file>`（提示词里有一段说明）。Dream 可以读、可以在项目笔记里引用它们，但不能修改：`dream_submit` 里凡是以它们为目标、或在 `moved_to`/`merges` 里出现它们的改动都会被拒绝，提示把更正写进项目笔记。共享笔记只由用户手动编辑。

### 16.7 页面状态在 frontmatter（`src/memory-body.js`）

- 页面状态由 frontmatter 的 `status`（`current` 缺省、`superseded`、`retired`、`historical`）决定，`valid_from`、`superseded_by` 一并保存。`isCurrentPage` / `memoryStatusOf` 只读 frontmatter（传 `readEntry` 结果、列表项或 frontmatter 对象），不再解析正文里的 `STATUS:` 行；非 `current` 的页面不进索引、召回和默认检索。
- 写入时 `lifecycle` 参数整体替换这三个字段，不传则保留。用户亲手的写入（引用用户原话的 `memory_save`/`memory_update`、`/remember`）按当前值生效并清除旧状态；`memory_save` 的 `historical: true` 只在抽取且引文含「旧/历史」措辞时接受；Dream 的 `status` 要求同时 `retire: true`。
- 索引行在描述前加 `[env]` 与 `[not env]` 短标签（来自 `env` / `not_env`），计入 200 字符行预算，描述先被截断；`reconcileIndex` 会给缺标签的行补上。

### 16.8 宿主工具流水线事实（静态核对 DSH app.asar，未在线实测）

- 每次工具调用的顺序：`tools/pre-execute` 瀑布流 → 仅当结果是 `ask` 才弹用户权限询问 → 结果为 `allow` 时才跑 `ctx.tools.guard()` → `tools/execute` → `tools/post-execute` → `finalizeContent` → 只读的 `tools/result`。插件在 `tools/pre-execute` 里自己返回 `deny` 时，用户不会被询问；`guard` 的拒绝发生在用户批准之后。被拒绝的调用同样经过 `tools/post-execute`。
- `tools/post-execute(exec, result, next)` 与 `tools/result(exec, result)` 收到的 `result` 是 `ToolExecutionSuccess {isError:false, value, content, meta?, additionalContexts?}` 或 `ToolExecutionFailure {isError:true, error, content}`。`bash`/`pwsh` 的 `value` 是 `{kind:'foreground', cwd, exitCode:number|null, signal, timedOut, aborted, timeoutMs, stdout:{text,truncated}, stderr:{...}, sandbox?}`（后台为 `{kind:'background', jobId}`），所以前台命令有结构化 `exitCode`；`content` 的文本末尾才有 `[exit code: N]`，退出码 0 不写标记。`parseExitStatus` 只在渲染文本上拆标记。

### 16.9 行动时检查（`src/action-checks.js`）

- `tools/pre-execute` 先取得宿主决定。只有 `allow` 才进入规则检查，`ask`、`deny` 和 `cancel` 原样返回。`tools/post-execute` 仅追加附注，保留下游返回内容。
- 仅项目内经用户明确确认的限制可触发一次拦截。需要台账为 `user-explicit`，内容和规则指纹匹配，版本仍然有效且来源可用。`user-citation` 只说明引文存在。模型提炼的规则、共享层笔记和环境不明的限制仅作提示。`not_env` 限于该笔记列出的命令，`avoid` 按命令词前缀匹配。`isolate` 会话跳过检查，`learn: false` 会话不回写结果。
- 原样重试的成功和失败只计入执行统计。历史字段 `blockWrong` 和 `blockHeld` 分别保留这两个计数。旧记录中的 `block` 不参与纠正计数、降权或 Dream 反例复查。原检查恢复时另记 `recovered`。
- 用户纠正：`memory_update` 在引用用户原话时写入后记 `state.lastCorrection`（文件与写入后哈希），`/memory undo` 先取它，用 `store.restoreFromHistory()` 从 `.history` 最新快照还原（文件已变则不动）；`superseded_by` 把旧笔记置为 `status: superseded` 并保留正文。

### 开场召回后的验收与复查

通过 `memory_read` 得到的经验只参与读取完成以后的行动归因。读到历史快照、失效内容或与环境冲突的笔记时，执行结果不计入这条经验。指定目标环境后，读取得到的反馈计数只包含能归到这个环境的观察。

前台命令优先使用宿主给出的结构化退出码。旧会话中，仅已知的宿主 shell 调用可按无退出标记代表零的约定解释。后台任务、超时、中断以及没有退出状态的普通业务工具不能据此算作通过。工具结果仍可作为原始观察引用，成功执行和独立验收分别记录。

一次用户请求可以有多次失败。运行时和状态文件都用 `mergeRecallExposures` 把迟到的开场笔记补到这次请求的每条失败记录，保留笔记最早送达的步骤。下一轮用户纠正时，归因会同时检查上一轮所有候选，指向多条笔记的纠正不会算给其中某一条。

调度器在回合结束时读取事件，每份相关笔记只读取一次当前版本。它把本轮的执行结果、恢复计数和去重凭据交给 `ProjectState.recordRecallOutcomes`，在同一把文件锁内一次写入。写入前再次检查会话开关。行动检查产生的即时反馈仍在操作完成时记录。

召回排序、直接读取、面板和 Dream 复查会过滤已关闭学习或隔离会话的观察记录。过滤只改变读取结果。观察记录有数量上限，发生撤回时只用仍能归属到可用会话的证据判断是否验证成功。无逐会话来源的历史累计计数保留。直接读取可用 `context` 指定环境，返回与自动召回相同的适用性判断，同时保留原文供核查。

开场召回的项目笔记如果能唯一匹配一次成功的 `run` 或 `edit`，随后按原文执行的 `verify` 返回非零退出码，`procedureOutcomes` 会把行动和验收结果一起交给 Dream 复查。无关操作、不同环境或命令工作目录不一致会中断归因。同轮重试相同检查通过后记为 `followed`，不凭这一条记录认定原故障已修复。若执行期召回也捕获了同一次失败，优先保留包含原故障的记录。

同一环境、同一版本的笔记有待处理反例时，自动召回只提示需要复核的步骤。直接引用它的 Wiki 指南也遵循这条规则。Dream 已提交修正但用户尚未决定时，提示继续保留。手动查看原文和审阅证据不受影响。

### 16.10 过程历史与 Wiki 原句复核

- `tool-evidence.js` 索引版本 3：每行附归一命令（过密钥扫描）、首条报错行、`recovery`（同会话内同命令后来以退出码 0 重跑前的其他命令与编辑文件）。宿主对成功命令不写退出标记，故“有命令、无标记、无错误”按退出码 0 记；脚本 `EXIT=` 不再被当作退出状态。每个回合结束都会索引（不再只在失败时）。
- 失败召回每轮最多 3 次（`MAX_FAILURE_RECALLS`），每次失败一份回写记录（按失败 seq 区分）；`lastRecoveryFor` 只读索引，把同命令或同报错行的上次恢复过程作为第二条 `RECALL_SOURCE_KIND` 消息附上，标注为历史数据。`memory_search` 的 `history: true` 复用 `lookupToolEvidence`（`force`）。
- Wiki 页 frontmatter 增加 `cited_quotes`（`文件=原句`）。被引笔记哈希变化时 `wikiModifiedSources` 先用 `normalizeForMatch` 本地核对原句：全部仍在则视为未改（不进复查），任一缺失才标记该页；页面字数上限按直接引用来源数放宽（每多一个来源加半页，至多翻倍）。
