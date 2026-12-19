# 代码导航

版本来自 `package.json` **0.37.1**。入口 `index.js` 只装配插件。前端入口 `web/entry.js`，发布文件 `client.js` 由 `npm run build` 生成。

## 从使用入口定位

| 入口 | 调用方向 | 边界 |
| --- | --- | --- |
| 会话开场 | inject → opening → opening-pins、store | 稳定策略进 `systemPrompt.section`；目录、置顶、规则在独立 `memory-context` 上下文。`recallMode` 为 off 时不注入，四个工具仍可调用 |
| 检索与阅读 | tools → tool-read → tool-evidence → project-sessions、tool-results | 仅同项目、未隔离的可用会话。按会话和序号回查原文，工具调用需配对结果 |
| 显式保存与更正 | tools → tool-save、tool-update → tool-write → store | 校验引文、密钥、路径、版本。`recheckSources` 用于复核来源。共享笔记用 `user/<file>` 定位 |
| 面板 | http → status → notes、settings、dream、backups | 四个视图共用服务。命令直接调用本地服务。业务工具没有执行前后拦截 |
| 委派提案 | tool-save、tool-update → agent-proposal → state-dream | propose 在独立待审目录起草新建或基于已读版本的修改。作者、祖先和引文随提案保存。同名提案由人工发起合并，提交合并稿时原子更新队列 |
| 定时起草 | commands → dream-schedule → DSH schedule → session/event → runtime.startDream | 默认关闭。支持 new_once 时使用独立项目会话，单条投递通过 agent/pre-step 核对宿主回执后独立起草。混合任务和旧宿主走 session/event。持久化去重。没有自动采纳入口 |
| 起草 | dream-agent → dream-review → dream-subagent、dream-workspace → dream-shadow | 手动或宿主定时请求启动受限子代理。子代理只能读获准材料、提交带引文的副本变更。`wiki_index.md` 随笔记生成 |
| 审阅和撤销 | status-dream → dream → dream-shadow → store-publication、store-restore | 人工选择，核对来源及副本哈希，在写事务中发布。失败回滚，撤销前检查后续改动 |

## 存储和迁移

项目以 Markdown 为主。`MEMORY.md` 和 Wiki 目录可重建。仓库源文件变更、引用笔记变更均会提示复核。归档优先于复核，其余笔记有效。打开页面或保存笔记不会启动 Dream。

`.state.json` 保留待审副本、最近运行结果、更正版本和切换恢复凭据。旧归因、曝光、抽取游标和覆盖进度不再写入。无法解析的状态保留备份，`stateRecovery` 记录恢复位置。`.session-flags.json` 独立保存隔离和学习开关。旧置顶可从 `.verification.json` 读回，修改后写 `.pins.json`。不会批量删除本机数据。独占锁失败时不再降级为无锁运行。

远程项目使用 `hosts/remote-<sha256>`，输入为宿主 ID 与远程目录。禁用本机共享笔记、全局规则和本机源码探测。切换执行宿主时截断历史回读范围。远端源码通过宿主 execHosts 在目标机解析真实路径和文件，缺少注册或不可读时返回 unknown。离线投影缺失时回读宿主原始会话，只有日志身份和执行宿主可确认才参与检索。分支读取排除继承事件，父链学习和隔离限制传递到后代。

历史查找先按项目和隐私过滤，再用 `sessionQuery.searchSessions` 缩小候选。DSH 0.3.0-rc.4 的全文搜索不索引 PTC 内部回执，因此同一批候选还会补入允许读取的 PTC 会话。合计最多核对 24 个会话，超出时报告覆盖不完整。原生查询成功时不用本地持久化倒排数据，命中片段不作证据。缺少接口或宿主查询异常时沿用兼容索引。

宿主 `sessionData` 维护会话访问过的本地目录和是否有 PTC 回执，供筛选候选使用。读取时重新按原始 `workspace-root/change` 事件划分区段。同一项目内切换子目录保留历史，跨本地项目只返回目标项目的区段，切换执行宿主仍截断旧历史。检索、Dream 和发布复核共用 `projectSessions().readEvents`。当前会话直接引用也经过 `ownEvents`。PTC 开始和结束事件按调用身份、工具名和参数配对，保留原始序号，排除程序自己打印的外层回执。

Dream 在子代理作用域内使用宿主 `restrict`、`setRoot` 和 `guard`。后两者在宿主提供对应接口时分别过滤工具声明和拒绝越界调用。四个 Dream 工具和宿主的 `structured_output` 使用同一份允许名单。运行结束后按宿主上报的总量或互斥的输入、缓存读、缓存写、输出四项统计用量。失败与取消也保留可取得的用量，缺少报告时显示未知。

## 模块清单

| 职责 | 文件 |
| --- | --- |
| 装配、配置与项目上下文 | `src/build-id.js` · `src/config.js` · `src/identity.js` · `src/log.js` · `src/meta.js` · `src/paths.js` · `src/runtime-background.js` · `src/runtime-config.js` · `src/runtime.js` · `src/session-cwd.js` · `src/session-kind.js` · `src/session-lineage.js` · `src/remote-sources.js` |
| 首轮规则与置顶 | `src/inject.js` · `src/opening-pins.js` · `src/opening.js` · `src/rules.js` |
| 命令和本机 HTTP 面板 | `src/commands.js` · `src/http.js` · `src/status-backups.js` · `src/status-common.js` · `src/status-dream.js` · `src/status-notes.js` · `src/status-settings.js` · `src/status.js` |
| 按需读写和原始回执 | `src/citation.js` · `src/git-ignored.js` · `src/project-sessions.js` · `src/session-events.js` · `src/tool-common.js` · `src/tool-evidence.js` · `src/tool-read.js` · `src/tool-results.js` · `src/tool-save.js` · `src/tool-update.js` · `src/tool-write.js` · `src/tools.js` |
| 整理与发布 | `src/agent-proposal.js` · `src/dream-risk.js` · `src/dream-schedule.js` · `src/dream-agent.js` · `src/dream-review.js` · `src/dream-run.js` · `src/dream-shadow.js` · `src/dream-subagent.js` · `src/dream-workspace.js` · `src/dream.js` |
| Markdown 文件、目录、搜索与备份 | `src/frontmatter.js` · `src/import-export.js` · `src/metrics.js` · `src/recall-aliases.js` · `src/retrieval-terms.js` · `src/store-catalog.js` · `src/store-files.js` · `src/store-format.js` · `src/store-index.js` · `src/store-notes.js` · `src/store-publication.js` · `src/store-restore.js` · `src/store-search.js` · `src/store.js` |
| 证据、范围、引用和写入边界 | `src/memory-applicability.js` · `src/memory-body.js` · `src/memory-source-policy.js` · `src/memory-version.js` · `src/policy.js` · `src/secrets.js` · `src/sources.js` · `src/trust.js` · `src/user-layer.js` · `src/wiki-citations.js` · `src/wiki-reference.js` · `src/wiki.js` · `src/write-review.js` |
| 状态与文件事务 | `src/async-io.js` · `src/atomic-file.js` · `src/lock.js` · `src/state-dream.js` · `src/state-format.js` · `src/state.js` |

运行 `npm run verify` 检查模块可达性、依赖方向、客户端产物与测试。验收说明见 [接口文档](INTERFACES.md)。
