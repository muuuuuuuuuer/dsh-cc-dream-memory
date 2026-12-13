# 记忆插件的架构与排查路径

版本基线为 `package.json` **0.36.0**。本文描述当前源码，包含基线之后的本地重构。安装和日常操作见[使用手册](manual.zh.md)，参数、工具、命令与 HTTP 见[接口契约](INTERFACES.md)。

## 从两个入口定位问题

```text
index.js
├─ MemoryRuntime                         项目注册、会话归属、缓存通知
│  ├─ RuntimeConfig                      配置读取、热更新、覆盖项
│  ├─ 项目上下文
│  │  ├─ MemoryStore                     笔记与索引事务
│  │  └─ ProjectState                    调度进度、隐私开关、审阅队列
│  └─ BackgroundTasks                    后台生命周期、取消、排空
│     ├─ DreamAgent                      选材、执行、生成待审副本
│     └─ DreamEngine                     审阅、发布、撤销
├─ registerInjection                     开场快照、按轮选择兼容分支
├─ registerTools                         前台读、搜、存、改
├─ registerScheduler                     监听会话、抽取、触发 Dream
├─ registerActionChecks                  工具使用与纠错反馈
├─ registerCommands                      命令
└─ registerHttpApi                       面板请求
web/entry.js → 面板、状态条、工具行 → 本地 HTTP 服务
```

树中每个节点表示一个组装责任。命令和 HTTP 共用状态服务，底层读写和文本解析可以复用。入口向下传递项目上下文与所需能力。持久化模块不导入工作流，同级功能通过父入口协作。宿主负责权限、版本、引文原文和说话人、预算、落盘及审阅。模型判断内容是否值得保留，审阅人决定是否发布。

## 六条常用路径

1. **项目选错或跨项目串读**。跟踪 `forAgent` 或 `forSessionId` → `identityFor` → `storeFor`。先核实会话的工作目录和项目身份，再看项目目录对应的实例。相同项目的并发打开复用在途请求。共享用户层按配置单独打开，Dream 以只读别名 `user-layer--<file>` 引用。
2. **开场未刷新**。先确认写入已生效，再看 `invalidateMemory(project, reason, scope)`。项目事件按存储实例匹配，用户层广播到全部会话。注入器保留已完成且没有置顶的普通快照，正在构建、带置顶、配置或授权改变等情况按刷新规则重建。Dream 采纳和撤销从运行时发通知，纯暂缓、全部拒绝或无内容可撤销不应误刷。
3. **召回缺失**。默认 `agent` 从目录、置顶提示和四个工具按需查阅。`off` 保留原索引。仅 `model` 在进入有效轮次时创建兼容流水线，依次查候选池、选择器、交付和回执。超过 `recallWaitMs` 的结果只能在原轮次补交。退出该模式时释放订阅，丢弃未交付的选择。
4. **自动抽取卡住**。从 `session/event` 跟踪到项目串行队列、会话游标和模型调用。只保存用户明确提供的事实、偏好和逐项可引用的步骤。合成流程和 Wiki 由 Dream 处理。调用前检查待审会话，写入前在锁内复查。遇到 `dream-pending` 只定时检查队列，审结后恢复。旧窗口退避过期后，新窗口重新计算失败次数。单次指令不成为长期事实。
5. **Dream 漏读或来源存疑**。按运行 ID 查看输入快照、摘要展示记录、已实际交付的会话页、提交和审阅结果。只有读取过原文或完整展示过摘要的条目可登记跳过。未展示的会话仍待处理。部分分页进度与完整覆盖分开维护。核对 `sessionsRead`、`sessionsScreened` 和 `sessionsReviewed`，避免把登记量当阅读量。
6. **Wiki 过期**。Wiki 以另一种形态回到了插件里。同目录的 `wiki_*.md` 由 Dream 维护，`wiki_index.md` 提供导航。读工具、注入、搜索和草稿预审共用来源检查。优先比较 `cited_versions`，条件未变且引文仍在当前正文时可继续使用。缺版本的旧 Dream 页按显式目标和页面修改时间保守判断，删除、失效或更新的来源进入复核。时间戳相同或被外部工具保留时，旧页无法证明内容未变。新页保留全部笔记依赖，限制会话指针数量。源码来源核实后才使用 `recheckSources` 刷新基线。

## 笔记与状态的落盘边界

`MemoryStore` 组装同一个 `StorageBackend`、`NoteRepository` 和 `IndexCatalog`。笔记仓库负责解析、版本、内容校验、历史和写入。目录服务只依赖仓库与文件后端。门面在同一写事务里先改笔记，再更新索引。发布、恢复、账本分别是函数模块，通过显式接口使用同一后端。外部编辑造成目录漂移时，用 `auditIndex` 定位，再由 `reconcileIndex` 修复。

| 项目下的路径 | 用途及恢复依据 |
|---|---|
| `memory/MEMORY.md`、`memory/*.md` | 目录与原始 Markdown。目录预算只限制展示。手写行和正文分别保留。 |
| `memory/.verification.json` | 记录字段指纹及置顶信息。手写验证标记不能代替账本。 |
| `.state.json`、`.session-flags.json` | 进度与隐私分开持久化。修改先在锁内读取新状态。损坏状态备份到带内容摘要的文件，`stateRecovery` 记录原因和位置。隐私标志不可用时关闭学习并隔离会话。 |
| `.consolidate-lock`、`.write.lock` | 分别协调 Dream 与写事务。关键写入拿不到锁时返回错误，不再降级为无锁运行。嵌套写只复用仍有效的事务。 |
| `.dreams/`、`.dream-switch.json` | 运行清单、检查点、草稿、批次及发布日志。中断后先核对收据与文件指纹，避免恢复覆盖人工编辑。 |
| `.history/`、`.trash/` | 分别保留修改前的版本和移除批次。恢复前读取并检查整批源文件。 |
| `.metrics.json`、`.dream-log.md`、`memory-rules.md` | 使用统计、操作日志与项目规则。 |

重要替换写入使用同目录临时文件，写完后调用 [FileHandle.sync()](https://nodejs.org/docs/latest-v24.x/api/fs.html#filehandlesync)，关句柄再重命名。对短暂的文件占用做有限重试，持续失败要让调用方看到。单文件替换不能保证多文件一起成功，Dream 用发布日志、备份和收据衔接。影子草稿在采纳前还要校验版本、授权、来源和依赖组。缺自动来源而由人确认的文件记入 `confirmedWithoutSource`，撤销也要检查采纳后的版本。

## 模块清单

每行从负责该分支的入口向下读。链接直达实现。

### 注册、配置和会话

| 模块 | 职责 |
|---|---|
| [`src/runtime.js`](../src/runtime.js)、[`src/runtime-config.js`](../src/runtime-config.js)、[`src/runtime-background.js`](../src/runtime-background.js) | 分别管理项目与会话、配置同步、后台任务和 Dream 调用。 |
| [`src/config.js`](../src/config.js)、[`src/meta.js`](../src/meta.js)、[`src/build-id.js`](../src/build-id.js) | 配置默认值和调优项、版本与健康信息、构建指纹。 |
| [`src/identity.js`](../src/identity.js)、[`src/paths.js`](../src/paths.js)、[`src/git-ignored.js`](../src/git-ignored.js) | 解析项目身份、工作区和磁盘布局，检查忽略目录。 |
| [`src/project-sessions.js`](../src/project-sessions.js)、[`src/session-events.js`](../src/session-events.js)、[`src/session-kind.js`](../src/session-kind.js) | 筛出本项目会话，解析原始消息、工具事件与委派类型。 |
| [`src/user-layer.js`](../src/user-layer.js)、[`src/memory-source-policy.js`](../src/memory-source-policy.js)、[`src/trust.js`](../src/trust.js) | 解析共享层引用、检查来源授权、计算有效信任。 |
| [`src/rules.js`](../src/rules.js)、[`src/log.js`](../src/log.js) | 加载和保存可编辑规则，统一告警输出。 |

### 工具、正文和证据

| 模块 | 职责 |
|---|---|
| [`src/tools.js`](../src/tools.js)、[`src/tool-common.js`](../src/tool-common.js)、[`src/tool-read.js`](../src/tool-read.js) | 注册工具，定位上下文和权限，执行读取及检索。 |
| [`src/tool-save.js`](../src/tool-save.js)、[`src/tool-update.js`](../src/tool-update.js)、[`src/tool-write.js`](../src/tool-write.js) | 新增、修改及删除入口，共用写入证据、作用域和工具字段。 |
| [`src/policy.js`](../src/policy.js)、[`src/write-policy.js`](../src/write-policy.js)、[`src/write-review.js`](../src/write-review.js) | 相似和冲突提示、写入候选准备、局部更正和历史段。 |
| [`src/memory-body.js`](../src/memory-body.js)、[`src/memory-applicability.js`](../src/memory-applicability.js)、[`src/memory-version.js`](../src/memory-version.js) | 当前正文及生命周期、适用条件与执行字段、内容和规则指纹。 |
| [`src/citation.js`](../src/citation.js)、[`src/claim-support.js`](../src/claim-support.js)、[`src/correction-coverage.js`](../src/correction-coverage.js) | 核对会话原文和说话人，定位缺乏支持的变更，判断更正是否已经覆盖。 |
| [`src/sources.js`](../src/sources.js)、[`src/secrets.js`](../src/secrets.js)、[`src/verification-ledger.js`](../src/verification-ledger.js) | 校验仓库来源与版本、扫描敏感内容、按字段核实账本。 |
| [`src/action-checks.js`](../src/action-checks.js)、[`src/tool-results.js`](../src/tool-results.js)、[`src/tool-evidence.js`](../src/tool-evidence.js) | 记录行动反馈、提取真实工具结果、建立失败与恢复证据索引。 |

### 开场和召回

| 模块 | 职责 |
|---|---|
| [`src/inject.js`](../src/inject.js)、[`src/opening.js`](../src/opening.js)、[`src/opening-pins.js`](../src/opening-pins.js) | 维护会话快照，构造开场文本和目录，核验置顶版本。 |
| [`src/recall.js`](../src/recall.js)、[`src/recall-model.js`](../src/recall-model.js) | 按实时配置分派。兼容分支拥有轮次、失败触发和迟到结果。 |
| [`src/recall-pool.js`](../src/recall-pool.js)、[`src/recall-selector.js`](../src/recall-selector.js)、[`src/recall-delivery.js`](../src/recall-delivery.js) | 收集可见候选、按预算选择、交付和去重。 |
| [`src/recall-candidates.js`](../src/recall-candidates.js)、[`src/recall-text.js`](../src/recall-text.js) | 排序与诊断候选，按长度预算呈现。 |
| [`src/retrieval-terms.js`](../src/retrieval-terms.js)、[`src/recall-aliases.js`](../src/recall-aliases.js) | 切分检索词，展开别名及词边界。 |
| [`src/recall-events.js`](../src/recall-events.js)、[`src/recall-ledger.js`](../src/recall-ledger.js)、[`src/recall-outcomes.js`](../src/recall-outcomes.js) | 把执行事件转成反馈，合并曝光记录并评估复用结果。 |

### 自动抽取与 Dream

| 模块 | 职责 |
|---|---|
| [`src/scheduler.js`](../src/scheduler.js)、[`src/auto-extract.js`](../src/auto-extract.js)、[`src/readiness.js`](../src/readiness.js) | 调度、退避和唤醒，处理用户引文窗口，计算 Dream 启动条件。 |
| [`src/dream-trigger.js`](../src/dream-trigger.js)、[`src/dream-topics.js`](../src/dream-topics.js)、[`src/dream-focus.js`](../src/dream-focus.js) | 确定触发事件、主题及本轮待核查材料。 |
| [`src/dream-agent.js`](../src/dream-agent.js)、[`src/dream-run.js`](../src/dream-run.js)、[`src/dream-draft.js`](../src/dream-draft.js) | 编排运行，维护清单、检查点与统计，初始化或恢复草稿。 |
| [`src/dream-sessions.js`](../src/dream-sessions.js)、[`src/dream-transcript.js`](../src/dream-transcript.js)、[`src/dream-session-text.js`](../src/dream-session-text.js)、[`src/dream-search.js`](../src/dream-search.js) | 选取会话与记录覆盖，冻结材料、渲染分页并提供搜索。 |
| [`src/dream-worker.js`](../src/dream-worker.js)、[`src/dream-subagent.js`](../src/dream-subagent.js)、[`src/dream-prompt.js`](../src/dream-prompt.js) | 驱动子任务、跟踪并发及取消、拼装上下文并记录完整摘要。 |
| [`src/llm-call.js`](../src/llm-call.js)、[`src/tool-loop.js`](../src/tool-loop.js) | 调用模型并处理错误，驱动带预算的工具循环。 |
| [`src/dream-workspace.js`](../src/dream-workspace.js)、[`src/dream-submit.js`](../src/dream-submit.js) | 提供草稿工具，校验提交、跳过和结束请求。 |
| [`src/dream-coverage.js`](../src/dream-coverage.js)、[`src/dream-evidence.js`](../src/dream-evidence.js)、[`src/dream-review.js`](../src/dream-review.js) | 检查工具观察覆盖、绑定引文与版本、完成差异预审。 |
| [`src/dream-shadow.js`](../src/dream-shadow.js)、[`src/dream-proposals.js`](../src/dream-proposals.js)、[`src/dream.js`](../src/dream.js) | 影子复制和差异、依赖分组及待审视图、采纳与撤销。 |
| [`src/wiki.js`](../src/wiki.js)、[`src/wiki-citations.js`](../src/wiki-citations.js)、[`src/wiki-reference.js`](../src/wiki-reference.js) | 维护页面预算和链接图，合并来源与版本，解析共享的引用格式。 |

### 持久化和状态

| 模块 | 职责 |
|---|---|
| [`src/store.js`](../src/store.js)、[`src/store-files.js`](../src/store-files.js)、[`src/store-notes.js`](../src/store-notes.js)、[`src/store-catalog.js`](../src/store-catalog.js) | 写事务门面、文件后端、笔记仓库、目录与检索。 |
| [`src/frontmatter.js`](../src/frontmatter.js)、[`src/store-format.js`](../src/store-format.js)、[`src/store-index.js`](../src/store-index.js)、[`src/store-search.js`](../src/store-search.js) | 读写元数据，规范字段及文件名，渲染索引，计算检索分值与片段。 |
| [`src/store-publication.js`](../src/store-publication.js)、[`src/store-restore.js`](../src/store-restore.js)、[`src/store-ledger.js`](../src/store-ledger.js) | 记录发布与恢复日志、还原文件和批次、读写验证账本。 |
| [`src/state.js`](../src/state.js)、[`src/state-format.js`](../src/state-format.js) | 项目状态读写、锁与隐私标志，规范状态格式和默认值。 |
| [`src/state-dream.js`](../src/state-dream.js)、[`src/state-extract.js`](../src/state-extract.js)、[`src/state-recall.js`](../src/state-recall.js) | 分别维护待审和运行覆盖、抽取游标及更正、曝光和忽略记录。 |
| [`src/async-io.js`](../src/async-io.js)、[`src/atomic-file.js`](../src/atomic-file.js)、[`src/lock.js`](../src/lock.js)、[`src/metrics.js`](../src/metrics.js) | 限制并发并响应取消、原子写与瞬时重试、互斥和使用统计。 |

### 命令与面板

| 模块 | 职责 |
|---|---|
| [`src/commands.js`](../src/commands.js)、[`src/http.js`](../src/http.js)、[`src/status.js`](../src/status.js)、[`src/status-common.js`](../src/status-common.js) | 命令路由、本机 HTTP 边界、状态服务组装及公共返回格式。 |
| [`src/status-notes.js`](../src/status-notes.js)、[`src/status-settings.js`](../src/status-settings.js)、[`src/status-dream.js`](../src/status-dream.js)、[`src/status-backups.js`](../src/status-backups.js) | 分开处理笔记、设置、Dream 和备份请求。 |
| [`src/import-export.js`](../src/import-export.js) | 导入与导出 Markdown 或完整备份。 |

## 改动与验收

- 面板由 `web/entry.js` 注册。标签页互不依赖，与宿主仅共用 Wiki 引用解析。改动面板或语言包后用 `npm run build` 生成根目录 `client.js`，再用 `npm run check:client` 核对。
- 新功能接入所属入口，新增模块同步上表。边界测试和校验脚本共用 `scripts/module-graph.mjs`，通过 [esbuild metafile](https://esbuild.github.io/api/#metafile) 读取两个入口的本地依赖和再导出。静态图无法证明运行时回调的行为。
- 用 `node --test test/module-boundaries.test.mjs test/project-invalidation.test.mjs` 检查依赖及真实通知范围。用 `npm run verify` 核对客户端、模块清单、语法和完整测试。真实模型的长期复用率与成本要单独实测。
